package io.github.manpreetgugga.boatify

import android.app.Activity
import android.content.Context
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import android.telephony.TelephonyManager
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import org.json.JSONObject
import java.util.Locale

// "Remove ads", the game's one purchase, behind the page's `BoatifyBilling`
// interface (web/src/platform/purchases.js has the contract).
//
// A line-for-line port of Scanaria's BillingManager (FileOcr,
// app/src/main/java/com/manpreet/fileocr/auth/BillingManager.kt, and the price
// label from util/PaymentUtils.kt), which is live on Google Play and has taken
// real payments: same Play Billing Library (8.3.0), same connection and
// reconnect, same product query, same purchase flow, same grant-only purchase
// check, same acknowledgement and the same messages to the buyer. What differs:
// the product id comes from the game (start); where Scanaria sets
// settings.isProUser this keeps `remove_ads` in its own preferences file and
// tells the page; and the price is sent only once Play returns the product,
// so the game shows the offer only then (the gate is the product being active
// in Play Console).
//
// Answers go to the page as window.BoatifyNative.onPurchase(json):
//   {"type":"product","label":...}  the price to print on the button, once
//                                   Play returns the product (Play's own
//                                   formatted price);
//   {"type":"owned"}                the player owns Remove ads (never sent for
//                                   "not owned": like Scanaria, an absent
//                                   purchase never takes it away);
//   {"type":"buy_ended","code":n}   Play's response code for a buy (0 OK,
//                                   1 cancelled, 7 already owned, others
//                                   failed; the buyer got a toast).
// The interface is called on a background thread; the work runs on the UI one.
class BillingBridge(
    private val activity: Activity,
    private val webView: WebView,
    private val prefs: SharedPreferences,
) {
    // Told (on the UI thread) the first time the player owns it: the ads
    // between voyages stop at once.
    var onOwned: (() -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())
    private val context: Context = activity.applicationContext
    private var billingClient: BillingClient? = null
    private var productId = ""

    @Volatile
    private var destroyed = false

    @Volatile
    private var isReady = false

    @Volatile
    private var productDetails: ProductDetails? = null

    /**
     * Why the last failure is kept: when the Buy button can't do anything, the
     * useful thing to tell the buyer is *why* setup failed, not the generic
     * "not ready". Written from Play's callback threads, read from the UI one.
     */
    @Volatile
    private var lastSetupError: String? = null

    private var reconnectAttempts = 0

    private val purchasesUpdatedListener = PurchasesUpdatedListener { billingResult, purchases ->
        when (billingResult.responseCode) {
            BillingClient.BillingResponseCode.OK -> {
                purchases?.forEach { handlePurchase(it) }
            }
            BillingClient.BillingResponseCode.USER_CANCELED -> {
                Log.d(TAG, "User cancelled the purchase flow")
            }
            BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> {
                // The account already owns the product but the game never
                // recorded it (e.g. a half-finished earlier attempt). Without this
                // branch every future tap just re-errors and the buyer is stuck
                // forever. Recover the entitlement from Play instead.
                Log.w(TAG, "Item already owned — restoring via queryPurchases()")
                showToast(humanReason(billingResult))
                queryPurchases()
            }
            else -> {
                Log.e(TAG, "Purchase error ${billingResult.responseCode}: ${billingResult.debugMessage}")
                showToast(humanReason(billingResult))
            }
        }
        emitBuyEnded(billingResult.responseCode)
    }

    // Whether the phone has it: kept by the app, so it holds from the first
    // frame and offline.
    @JavascriptInterface
    fun owned(): Boolean = isOwned(prefs)

    // Once per page load, with the product id (Scanaria: the BillingManager's
    // init). The page reloads after a cloud restore: a second call sends again
    // what Play already said instead of connecting twice.
    @JavascriptInterface
    fun start(id: String) {
        main.post {
            if (destroyed) return@post
            productId = id
            if (billingClient == null) {
                initializeBillingClient()
            } else {
                productDetails?.let { emitProduct(priceLabel(it)) }
                if (isOwned(prefs)) emitOwned()
                if (isReady) queryPurchases()
            }
        }
    }

    // Google Play's purchase screen (Scanaria: launchBillingFlow(activity)).
    @JavascriptInterface
    fun buy() {
        main.post {
            if (destroyed) return@post
            val code = launchBillingFlow(activity)
            if (code != BillingClient.BillingResponseCode.OK) emitBuyEnded(code)
        }
    }

    fun destroy() {
        destroyed = true
        main.removeCallbacksAndMessages(null)
        billingClient?.endConnection()
        billingClient = null
    }

    private fun initializeBillingClient() {
        billingClient = BillingClient.newBuilder(context)
            .setListener(purchasesUpdatedListener)
            .enablePendingPurchases(
                PendingPurchasesParams.newBuilder()
                    .enableOneTimeProducts()
                    .build()
            )
            .build()

        connectToPlayBilling()
    }

    private fun connectToPlayBilling() {
        billingClient?.startConnection(object : BillingClientStateListener {
            override fun onBillingSetupFinished(billingResult: BillingResult) {
                if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
                    Log.d(TAG, "Billing Setup Finished successfully")
                    reconnectAttempts = 0
                    lastSetupError = null
                    isReady = true
                    queryPurchases()
                    queryProductDetails()
                } else {
                    Log.e(TAG, "Billing setup failed ${billingResult.responseCode}: " + billingResult.debugMessage)
                    lastSetupError = humanReason(billingResult)
                    scheduleReconnect()
                }
            }

            override fun onBillingServiceDisconnected() {
                Log.w(TAG, "Billing service disconnected")
                isReady = false
                scheduleReconnect()
            }
        })
    }

    /**
     * Play unbinds the billing service routinely — a Play Store self-update, a
     * low-memory kill, or the process being frozen in the background all do it.
     * Backoff is exponential so a genuinely unavailable service isn't hammered.
     */
    private fun scheduleReconnect() {
        if (destroyed) return
        if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
            Log.e(TAG, "Billing reconnect gave up after $reconnectAttempts attempts")
            return
        }
        val delayMs = RECONNECT_BASE_DELAY_MS shl reconnectAttempts
        reconnectAttempts++
        main.postDelayed({ connectToPlayBilling() }, delayMs)
    }

    private fun queryProductDetails() {
        if (billingClient == null || !isReady) return

        val productList = listOf(
            QueryProductDetailsParams.Product.newBuilder()
                .setProductId(productId)
                .setProductType(BillingClient.ProductType.INAPP)
                .build()
        )

        val params = QueryProductDetailsParams.newBuilder()
            .setProductList(productList)
            .build()

        billingClient?.queryProductDetailsAsync(params) { billingResult, productDetailsResult ->
            if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
                val details = productDetailsResult.productDetailsList
                    .firstOrNull { it.productId == productId }
                productDetails = details
                if (details == null) {
                    // OK with an empty list is Play saying "this product isn't
                    // purchasable for this account/build" — a real, common failure
                    // that is NOT the same as the query erroring out.
                    Log.e(TAG, "Play returned no purchasable details for $productId")
                    lastSetupError = PRODUCT_UNAVAILABLE_MESSAGE
                } else {
                    lastSetupError = null
                    Log.d(TAG, "Found product details: $details")
                    emitProduct(priceLabel(details))
                }
            } else {
                Log.e(TAG, "Query product details failed ${billingResult.responseCode}: " + billingResult.debugMessage)
                lastSetupError = humanReason(billingResult)
            }
        }
    }

    // Returns Play's answer to opening the sheet (OK when it opened).
    private fun launchBillingFlow(activity: Activity): Int {
        val details = productDetails
        if (billingClient == null) {
            Log.e(TAG, "BillingClient not initialized")
            showToast("Play Billing Client is not connected")
            return BillingClient.BillingResponseCode.SERVICE_DISCONNECTED
        }
        if (details == null) {
            // Report the failure we actually recorded, and treat "no failure
            // recorded yet" as what it is: setup still in flight.
            Log.e(TAG, "ProductDetails not ready (lastSetupError=$lastSetupError)")
            showToast(lastSetupError ?: "Still connecting to Google Play. Please try again in a moment.")
            return BillingClient.BillingResponseCode.ITEM_UNAVAILABLE
        }

        val productDetailsParamsList = listOf(
            BillingFlowParams.ProductDetailsParams.newBuilder()
                .setProductDetails(details)
                .build()
        )

        val billingFlowParams = BillingFlowParams.newBuilder()
            .setProductDetailsParamsList(productDetailsParamsList)
            .build()

        val launchResult = billingClient?.launchBillingFlow(activity, billingFlowParams)
            ?: return BillingClient.BillingResponseCode.SERVICE_DISCONNECTED
        if (launchResult.responseCode != BillingClient.BillingResponseCode.OK) {
            // The sheet never even opened — surface why instead of failing silently.
            Log.e(TAG, "launchBillingFlow failed ${launchResult.responseCode}: ${launchResult.debugMessage}")
            showToast(humanReason(launchResult))
        }
        return launchResult.responseCode
    }

    /**
     * Turns a raw Play Billing response code into something a *buyer* can act on.
     * Codes only the developer can fix map to the neutral "not available" line;
     * the raw code and debugMessage always go to logcat alongside it.
     */
    private fun humanReason(result: BillingResult): String = when (result.responseCode) {
        BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED ->
            "You already own Remove ads — restoring your purchase."
        BillingClient.BillingResponseCode.ITEM_UNAVAILABLE,
        BillingClient.BillingResponseCode.DEVELOPER_ERROR ->
            PRODUCT_UNAVAILABLE_MESSAGE
        BillingClient.BillingResponseCode.BILLING_UNAVAILABLE ->
            "Google Play billing is unavailable. Update the Play Store app and sign in to a " +
                "Google account, then retry."
        BillingClient.BillingResponseCode.SERVICE_UNAVAILABLE,
        BillingClient.BillingResponseCode.SERVICE_DISCONNECTED ->
            "Lost connection to Google Play. Please try again."
        BillingClient.BillingResponseCode.FEATURE_NOT_SUPPORTED ->
            "This device doesn't support in-app purchases."
        BillingClient.BillingResponseCode.ERROR ->
            "Payment failed (Google Play error). No money was charged — try again."
        else ->
            "Purchase failed (code ${result.responseCode}). No money was charged."
    }

    private fun showToast(message: String) {
        main.post { Toast.makeText(context, message, Toast.LENGTH_LONG).show() }
    }

    private fun queryPurchases() {
        if (billingClient == null || !isReady) return

        val params = QueryPurchasesParams.newBuilder()
            .setProductType(BillingClient.ProductType.INAPP)
            .build()

        billingClient?.queryPurchasesAsync(params) { billingResult, purchases ->
            if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
                var isOwned = false
                for (purchase in purchases) {
                    if (purchase.products.contains(productId) &&
                        purchase.purchaseState == Purchase.PurchaseState.PURCHASED
                    ) {
                        isOwned = true
                        if (!purchase.isAcknowledged) {
                            acknowledgePurchase(purchase)
                        }
                    }
                }
                // Grant-only, as in Scanaria: the absence of a Play purchase never
                // takes Remove ads away.
                if (isOwned) {
                    grant()
                }
                Log.d(TAG, "Query purchases completed. Remove ads owned: $isOwned")
            }
        }
    }

    private fun handlePurchase(purchase: Purchase) {
        if (purchase.products.contains(productId) &&
            purchase.purchaseState == Purchase.PurchaseState.PURCHASED
        ) {
            grant()
            if (!purchase.isAcknowledged) {
                acknowledgePurchase(purchase)
            }
        }
    }

    private fun acknowledgePurchase(purchase: Purchase) {
        val params = AcknowledgePurchaseParams.newBuilder()
            .setPurchaseToken(purchase.purchaseToken)
            .build()

        billingClient?.acknowledgePurchase(params) { billingResult ->
            if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
                grant()
                Log.d(TAG, "Purchase acknowledged successfully")
            } else {
                Log.e(TAG, "Acknowledge purchase failed: ${billingResult.debugMessage}")
            }
        }
    }

    // Owned, for good: written to the preferences before the page hears of it.
    // Nothing ever writes false.
    private fun grant() {
        val first = !isOwned(prefs)
        if (first) prefs.edit().putBoolean(KEY, true).apply()
        emitOwned()
        if (first) main.post { onOwned?.invoke() }
    }

    /**
     * The price to print on the Buy button (Scanaria's PaymentUtils.priceLabel):
     * Play's formatted price, because Play charges in the buyer's Play Store
     * country; the regional label only until the product details query answers.
     */
    private fun priceLabel(details: ProductDetails?): String =
        details?.oneTimePurchaseOfferDetailsList?.firstOrNull()?.formattedPrice
            ?: details?.oneTimePurchaseOfferDetails?.formattedPrice
            ?: if (isIndianUser()) PRICE_INR_LABEL else PRICE_USD_LABEL

    // SIM, network or locale country: any of the three being India is enough.
    private fun isIndianUser(): Boolean {
        val telephony = runCatching {
            context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
        }.getOrNull()
        val candidates = listOf(
            telephony?.simCountryIso,
            telephony?.networkCountryIso,
            context.resources.configuration.locales[0]?.country ?: Locale.getDefault().country,
        )
        return candidates.any { it?.equals("IN", ignoreCase = true) == true }
    }

    private fun emitProduct(label: String) = emit(JSONObject().put("type", "product").put("label", label))

    private fun emitOwned() = emit(JSONObject().put("type", "owned"))

    private fun emitBuyEnded(code: Int) = emit(JSONObject().put("type", "buy_ended").put("code", code))

    private fun emit(json: JSONObject) {
        if (destroyed) return
        val quoted = JSONObject.quote(json.toString())
        webView.post {
            if (!destroyed) {
                webView.evaluateJavascript(
                    "window.BoatifyNative && window.BoatifyNative.onPurchase && window.BoatifyNative.onPurchase($quoted)",
                    null,
                )
            }
        }
    }

    companion object {
        private const val TAG = "BoatifyBilling"

        // The preferences file and key that keep Remove ads (AdsBridge reads them too).
        const val PREFS = "purchases"
        private const val KEY = "remove_ads"

        fun isOwned(prefs: SharedPreferences): Boolean = prefs.getBoolean(KEY, false)

        /** Play drops the binding routinely; give up only after ~30s of trying. */
        private const val MAX_RECONNECT_ATTEMPTS = 5
        private const val RECONNECT_BASE_DELAY_MS = 1_000L

        /** Display-only, until Play answers; the charged price always comes from Play Console. */
        private const val PRICE_INR_LABEL = "₹99"
        private const val PRICE_USD_LABEL = "\$3.00"

        /**
         * Deliberately vague, because every cause is the seller's problem, not
         * the buyer's: an unverified merchant account, a build that didn't come
         * from Play, a region the product isn't sold in.
         */
        private const val PRODUCT_UNAVAILABLE_MESSAGE =
            "Remove ads isn't available to buy right now. Please try again later."
    }
}
