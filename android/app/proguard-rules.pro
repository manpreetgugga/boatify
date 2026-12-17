# The web game calls these through the BoatifyAndroid, BoatifyAds, BoatifyBilling
# and other bridges.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
