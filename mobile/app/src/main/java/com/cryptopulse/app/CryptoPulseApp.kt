package com.cryptopulse.app

import android.app.Application
import android.os.StrictMode
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import com.cryptopulse.app.data.local.ExchangeConnectionManager
import com.cryptopulse.app.data.local.TokenManager
import com.cryptopulse.app.data.local.exchangeDataStore
import com.cryptopulse.app.service.TradeAlertManager
import com.cryptopulse.app.telemetry.AndroidStage9Observer
import com.cryptopulse.app.telemetry.Stage9Json
import dagger.hilt.android.HiltAndroidApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import javax.inject.Inject

@HiltAndroidApp
class CryptoPulseApp : Application() {

    private val appInitScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var coldStartPersistedEnv: String? = null

    @Inject
    lateinit var okHttpClient: OkHttpClient

    @Inject
    lateinit var tokenManager: TokenManager

    @Inject
    lateinit var exchangeConnectionManager: ExchangeConnectionManager

    /**
     * Strictly read-only local DataStore lookup for cold-start session environment resolution.
     * Reads raw persisted values directly (no exchange API calls, no main-thread blocking) so
     * legacy `mainnet` maps safely to `realnet`, `demo` maps to `demo`, and missing/disconnected/
     * invalid/infrastructure values (`production`, `testnet`) fail closed to `unknown`.
     */
    private suspend fun readPersistedSessionEnvironmentReadOnly(): String {
        val resolved = try {
            val prefs = this@CryptoPulseApp.exchangeDataStore.data.firstOrNull()
            val isConnected = prefs?.get(KEY_IS_CONNECTED) == true
            val exchangeName = prefs?.get(KEY_EXCHANGE_NAME)?.trim().orEmpty()
            val rawEnv = prefs?.get(KEY_EXCHANGE_ENVIRONMENT)
            if (isConnected && (exchangeName.isEmpty() || exchangeName.equals("bybit", ignoreCase = true))) {
                Stage9Json.normalizeSessionEnvironment(rawEnv)
            } else {
                "unknown"
            }
        } catch (_: Throwable) {
            "unknown"
        }
        coldStartPersistedEnv = resolved
        return resolved
    }

    override fun onCreate() {
        super.onCreate()
        if (BuildConfig.DEBUG) {
            StrictMode.setVmPolicy(
                StrictMode.VmPolicy.Builder()
                    .detectLeakedClosableObjects()
                    .penaltyLog()
                    .build()
            )
        }
        // Authoritative notification channel initialization at application cold start
        TradeAlertManager.createNotificationChannel(this)
        // Asynchronous local DataStore warm-up (zero exchange API calls, zero main-thread blocking)
        appInitScope.launch {
            readPersistedSessionEnvironmentReadOnly()
        }
        if (::okHttpClient.isInitialized && ::tokenManager.isInitialized) {
            val fastEnvProvider: () -> String? = {
                val liveState = if (::exchangeConnectionManager.isInitialized) {
                    exchangeConnectionManager.connectionState.value
                } else {
                    null
                }
                when {
                    liveState != null -> if (liveState.first) liveState.third else "unknown"
                    else -> coldStartPersistedEnv
                }
            }
            val coldStartEnvResolver: suspend () -> String? = {
                val liveState = if (::exchangeConnectionManager.isInitialized) {
                    exchangeConnectionManager.connectionState.value
                } else {
                    null
                }
                if (liveState != null) {
                    if (liveState.first) liveState.third else "unknown"
                } else {
                    readPersistedSessionEnvironmentReadOnly()
                }
            }
            AndroidStage9Observer.init(
                context = this,
                okHttpClient = okHttpClient,
                tokenManager = tokenManager,
                environmentProvider = fastEnvProvider,
                suspendEnvironmentProvider = coldStartEnvResolver
            )
        }
    }

    companion object {
        private val KEY_IS_CONNECTED = booleanPreferencesKey("is_exchange_connected")
        private val KEY_EXCHANGE_NAME = stringPreferencesKey("exchange_name")
        private val KEY_EXCHANGE_ENVIRONMENT = stringPreferencesKey("exchange_environment")
    }
}
