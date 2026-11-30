package io.github.manpreetgugga.boatify

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.games.PlayGames
import com.google.android.gms.games.PlayGamesSdk
import com.google.android.gms.games.SnapshotsClient
import com.google.android.gms.games.snapshot.Snapshot
import com.google.android.gms.games.snapshot.SnapshotMetadataChange
import com.google.android.gms.tasks.Task
import org.json.JSONObject

// Google Play Games: sign-in, achievements, the leaderboards, and the progress
// (as a backup code) kept in a saved game. MainActivity only makes one when the
// build has a Play Games app id (app/build.gradle.kts); without one nothing
// here runs, the page never sees the BoatifyGames bridge and hides Play Games.
// Answers go to the page through window.BoatifyNative.onGames(event).
//
// The saved game is never written over blindly. The page says which copy it
// last wrote (the check after the code's last '.'); when the cloud holds a
// different one, written by another phone since, the page gets that copy back
// instead and decides (platform/games.js cloudChoice). A conflict Play Games
// reports (two phones wrote while one was offline) is settled for the
// server's copy, which then goes through the same test: this phone's own
// progress is never lost by that, it is still in the page's save.
class GamesBridge(private val activity: Activity, private val webView: WebView) {
    private var signedIn = false
    private var player = ""
    // One saved-game open at a time: Play Games refuses a second.
    private var busy = false
    // Achievements Google has confirmed, is being sent, or are waiting to go
    // again (offline), this run. Touched on the main thread only.
    private val unlocked = mutableSetOf<String>()
    private val unlocking = mutableSetOf<String>()
    private val waiting = mutableSetOf<String>()
    // Sends the waiting unlocks when the phone has a working connection again.
    private val online = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                activity.runOnUiThread { if (waiting.isNotEmpty()) unlockWaiting() }
            }
        }
    }

    // Leaderboard ids from the build, by the names the page uses.
    private val boards = mapOf(
        "stars" to BuildConfig.PLAY_GAMES_BOARD_STARS,
        "sea" to BuildConfig.PLAY_GAMES_BOARD_SEA,
        "streak" to BuildConfig.PLAY_GAMES_BOARD_STREAK,
        "wins" to BuildConfig.PLAY_GAMES_BOARD_WINS,
    ).filterValues { it.isNotEmpty() }

    fun start() {
        runCatching { activity.getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(online) }
        PlayGamesSdk.initialize(activity)
        // Play Games tries to sign the player in by itself at launch.
        PlayGames.getGamesSignInClient(activity).isAuthenticated().addOnCompleteListener { task ->
            signedInNow(task.isSuccessful && task.result.isAuthenticated(), "auto")
        }
    }

    fun stop() {
        runCatching { activity.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(online) }
    }

    private fun signedInNow(ok: Boolean, how: String) {
        signedIn = ok
        Log.i(TAG, "sign-in ($how): $ok")
        if (!ok) {
            player = ""
            send(JSONObject().put("kind", "signin").put("ok", false))
            return
        }
        PlayGames.getPlayersClient(activity).getCurrentPlayer().addOnCompleteListener { task ->
            player = if (task.isSuccessful) task.result?.getDisplayName().orEmpty() else ""
            send(JSONObject().put("kind", "signin").put("ok", true).put("name", player))
        }
    }

    private fun signIn() {
        PlayGames.getGamesSignInClient(activity).signIn().addOnCompleteListener { task ->
            signedInNow(task.isSuccessful && task.result.isAuthenticated(), "button")
        }
    }

    // A Play Games screen (leaderboards, achievements). The page hears when it
    // couldn't open, so a tap is never answered by nothing.
    private fun showScreen(what: String, intent: Task<Intent>, code: Int) {
        if (!signedIn) return signIn()
        intent.addOnCompleteListener { task ->
            val opened = try {
                if (task.isSuccessful && !activity.isFinishing) {
                    activity.startActivityForResult(task.result, code)
                    true
                } else {
                    false
                }
            } catch (e: ActivityNotFoundException) {
                false
            }
            Log.i(TAG, "show $what: $opened")
            if (!opened) send(JSONObject().put("kind", "show").put("ok", false).put("what", what))
        }
    }

    // The check a backup code ends with, "" for no code.
    private fun sumOf(code: String): String {
        val text = code.trim()
        return if (text.isEmpty()) "" else text.substringAfterLast('.', "")
    }

    // Open the saved game, settling any conflict for the server's copy. A
    // settled conflict can be followed by another, so a few rounds at most;
    // anything that goes wrong ends in null, and nothing is written.
    private fun openSave(snapshots: SnapshotsClient, create: Boolean, then: (Snapshot?) -> Unit) {
        fun step(task: Task<SnapshotsClient.DataOrConflict<Snapshot>>, round: Int) {
            val result = try {
                if (task.isSuccessful) task.result else null
            } catch (e: Exception) {
                null
            }
            if (result == null) {
                Log.i(TAG, "open failed: ${task.exception?.javaClass?.simpleName}")
                return then(null)
            }
            if (!result.isConflict()) return then(result.getData())
            val conflict = result.getConflict()
            Log.i(TAG, "conflict, round $round")
            if (conflict == null || round >= MAX_ROUNDS) return then(null)
            val settling = try {
                snapshots.resolveConflict(conflict.getConflictId(), conflict.getSnapshot())
            } catch (e: Exception) {
                null
            }
            if (settling == null) return then(null)
            settling.addOnCompleteListener { step(it, round + 1) }
        }
        val opening = try {
            snapshots.open(SAVE_NAME, create, SnapshotsClient.RESOLUTION_POLICY_MANUAL)
        } catch (e: Exception) {
            null
        }
        if (opening == null) return then(null)
        opening.addOnCompleteListener { step(it, 0) }
    }

    private fun readCode(snapshot: Snapshot): String? = try {
        snapshot.getSnapshotContents().readFully()?.toString(Charsets.UTF_8) ?: ""
    } catch (e: Exception) {
        null
    }

    // Write the code, unless the cloud holds a copy other than `expect` (the
    // one this phone last wrote, or last saw and chose to keep its own over)
    // and other than this code: then the page gets that copy back instead.
    private fun saveCode(code: String, about: String, expect: String) {
        val failed = JSONObject().put("kind", "saved").put("ok", false)
        if (!signedIn || busy) return send(failed)
        busy = true
        val snapshots = PlayGames.getSnapshotsClient(activity)
        openSave(snapshots, true) { snapshot ->
            if (snapshot == null) {
                busy = false
                return@openSave send(failed)
            }
            val pending = snapshot.getMetadata()?.hasChangePending() == true
            val cur = readCode(snapshot)
            val curSum = sumOf(cur.orEmpty())
            if (cur == null || (curSum.isNotEmpty() && curSum != expect && curSum != sumOf(code))) {
                Log.i(TAG, "save held back: ${if (cur == null) "unreadable" else "cloud changed"} (pending $pending)")
                snapshots.discardAndClose(snapshot)
                busy = false
                return@openSave send(
                    if (cur == null) failed
                    else JSONObject().put("kind", "saved").put("ok", false).put("changed", true).put("code", cur).put("sum", curSum),
                )
            }
            try {
                snapshot.getSnapshotContents().writeBytes(code.toByteArray(Charsets.UTF_8))
            } catch (e: Exception) {
                snapshots.discardAndClose(snapshot)
                busy = false
                return@openSave send(failed)
            }
            val change = SnapshotMetadataChange.Builder().setDescription(about.take(100)).build()
            snapshots.commitAndClose(snapshot, change).addOnCompleteListener { done ->
                busy = false
                val left = if (done.isSuccessful) done.result?.hasChangePending() == true else null
                Log.i(TAG, "save: ${done.isSuccessful} (pending before $pending, after $left)")
                send(JSONObject().put("kind", "saved").put("ok", done.isSuccessful))
            }
        }
    }

    // The code in the cloud, "" when there is none. A list read from the
    // phone's cache (offline) can't say there's none, so that's a failure:
    // the page then never writes over a save it couldn't see.
    private fun loadCode() {
        val failed = JSONObject().put("kind", "loaded").put("ok", false)
        if (!signedIn || busy) return send(failed)
        busy = true
        val snapshots = PlayGames.getSnapshotsClient(activity)
        snapshots.load(true).addOnCompleteListener { listed ->
            val data = if (listed.isSuccessful) listed.result else null
            val list = data?.get()
            if (data == null || list == null || data.isStale()) {
                Log.i(TAG, "load: list unavailable (stale ${data?.isStale()})")
                list?.release()
                busy = false
                return@addOnCompleteListener send(failed)
            }
            val meta = list.firstOrNull { it.getUniqueName() == SAVE_NAME }
            val found = meta != null
            val pending = meta?.hasChangePending() == true
            list.release()
            Log.i(TAG, "load: found $found (pending $pending)")
            if (!found) {
                busy = false
                return@addOnCompleteListener send(JSONObject().put("kind", "loaded").put("ok", true).put("code", "").put("sum", ""))
            }
            openSave(snapshots, false) { snapshot ->
                val code = snapshot?.let { readCode(it) }
                if (snapshot != null) snapshots.discardAndClose(snapshot)
                busy = false
                Log.i(TAG, "load: read ${code != null}")
                send(if (code == null) failed else JSONObject().put("kind", "loaded").put("ok", true).put("code", code).put("sum", sumOf(code)))
            }
        }
    }

    private fun send(event: JSONObject) {
        val json = event.toString()
        activity.runOnUiThread {
            webView.evaluateJavascript("window.BoatifyNative && window.BoatifyNative.onGames && window.BoatifyNative.onGames($json)", null)
        }
    }

    // Achievement ids from the page, comma-separated.
    private fun ids(list: String) = list.split(',').map { it.trim() }.filter { ID.matches(it) }.take(100)

    @JavascriptInterface
    fun state(): String = JSONObject().put("signedIn", signedIn).put("name", player).put("boards", boards.keys.joinToString(",")).toString()

    @JavascriptInterface
    fun signInNow() {
        activity.runOnUiThread { signIn() }
    }

    @JavascriptInterface
    fun showLeaderboards() {
        activity.runOnUiThread { showScreen("leaderboards", PlayGames.getLeaderboardsClient(activity).getAllLeaderboardsIntent(), SHOW_BOARDS) }
    }

    @JavascriptInterface
    fun showAchievements() {
        activity.runOnUiThread { showScreen("achievements", PlayGames.getAchievementsClient(activity).getAchievementsIntent(), SHOW_ACHIEVEMENTS) }
    }

    // Unlocks go straight to Google and wait for its answer. Play Games' queued
    // unlock() was seen to keep one earned offline from ever arriving, so an
    // unlock that fails waits here and goes again once the phone is back
    // online (and with the next one); the page also sends every earned medal
    // again at each launch. Sending one Google already has does nothing.
    @JavascriptInterface
    fun unlockAchievements(list: String) {
        val all = ids(list)
        activity.runOnUiThread {
            if (!signedIn) return@runOnUiThread
            if (all.isNotEmpty()) Log.i(TAG, "unlock ${all.size}: ${all.joinToString(",")}")
            for (id in all) unlock(id)
            unlockWaiting()
        }
    }

    private fun unlock(id: String) {
        if (!signedIn || id in unlocked || id in unlocking) return
        unlocking += id
        PlayGames.getAchievementsClient(activity).unlockImmediate(id).addOnCompleteListener { task ->
            unlocking -= id
            if (task.isSuccessful) {
                unlocked += id
                waiting -= id
                Log.i(TAG, "unlock $id: ok")
            } else {
                waiting += id
                val e = task.exception
                Log.i(TAG, "unlock $id: failed ${(e as? ApiException)?.statusCode ?: e}")
            }
        }
    }

    private fun unlockWaiting() {
        for (id in waiting.toList()) unlock(id)
    }

    @JavascriptInterface
    fun revealAchievements(list: String) {
        val all = ids(list)
        activity.runOnUiThread {
            if (!signedIn) return@runOnUiThread
            val client = PlayGames.getAchievementsClient(activity)
            for (id in all) client.reveal(id)
            if (all.isNotEmpty()) Log.i(TAG, "reveal ${all.size}: ${all.joinToString(",")}")
        }
    }

    @JavascriptInterface
    fun submitScore(board: String, score: Double) {
        val id = boards[board] ?: return
        if (score < 1 || score.isNaN()) return
        activity.runOnUiThread {
            if (signedIn) PlayGames.getLeaderboardsClient(activity).submitScore(id, score.toLong())
        }
    }

    @JavascriptInterface
    fun cloudSave(code: String, about: String, expect: String) {
        val text = code.take(200_000)
        activity.runOnUiThread { saveCode(text, about, expect) }
    }

    @JavascriptInterface
    fun cloudLoad() {
        activity.runOnUiThread { loadCode() }
    }

    private companion object {
        const val TAG = "BoatifyGames"
        const val SAVE_NAME = "no-paddle-progress"
        const val SHOW_BOARDS = 9001
        const val SHOW_ACHIEVEMENTS = 9002
        const val MAX_ROUNDS = 3
        // Play Games ids are letters, digits, '-' and '_'.
        val ID = Regex("""[A-Za-z0-9_-]{4,64}""")
    }
}
