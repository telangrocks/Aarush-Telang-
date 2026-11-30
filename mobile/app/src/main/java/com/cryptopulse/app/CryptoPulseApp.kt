package com.cryptopulse.app

import android.app.Application
import android.os.StrictMode
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import com.cryptopulse.app.data.local.TokenManager
import com.cryptopulse.app.data.local.exchangeDataStore
import com.cryptopulse.app.service.TradeAlertManager
import com.cryptopulse.app.telemetry.AndroidStage9Observer
import com.cryptopulse.app.telemetry.Stage9Json
import dagger.hilt.android.HiltAndroidApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import javax.inject.Inject

@HiltAndroidApp
class CryptoPulseApp : Application() {

    private val appInitScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var cachedSessionEnv: String? = null

    @Inject
    lateinit var okHttpClient: OkHttpClient

    @Inject
    lateinit var tokenManager: TokenManager

    /**
     * Pure, read-only mapping from persisted exchange DataStore preferences to canonical
     * telemetry session environment (`demo` | `realnet` | `unknown`).
     * Never calls exchange APIs and never defaults missing/invalid/disconnected sessions to `demo`.
     */
    private fun extractCanonicalSessionEnv(prefs: Preferences?): String {
        val isConnected = prefs?.get(KEY_IS_CONNECTED) == true
        val exchangeName = prefs?.get(KEY_EXCHANGE_NAME)?.trim().orEmpty()
        val rawEnv = prefs?.get(KEY_EXCHANGE_ENVIRONMENT)
        return if (isConnected && (exchangeName.isEmpty() || exchangeName.equals("bybit", ignoreCase = true))) {
            Stage9Json.normalizeSessionEnvironment(rawEnv)
        } else {
            "unknown"
        }
    }

    /**
     * Strictly read-only local DataStore lookup for cold-start session environment resolution.
     * Runs on Dispatchers.IO (zero main-thread blocking, zero exchange API calls).
     */
    private suspend fun readPersistedSessionEnvironmentReadOnly(): String {
        val resolved = try {
            extractCanonicalSessionEnv(this@CryptoPulseApp.exchangeDataStore.data.firstOrNull())
        } catch (_: Throwable) {
            "unknown"
        }
        cachedSessionEnv = resolved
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
        // Asynchronous local DataStore warm-up & live preference observer (zero exchange API calls, zero main-thread blocking)
        appInitScope.launch {
            this@CryptoPulseApp.exchangeDataStore.data
                .catch { cachedSessionEnv = "unknown" }
                .collect { prefs ->
                    cachedSessionEnv = extractCanonicalSessionEnv(prefs)
                }
        }
        if (::okHttpClient.isInitialized && ::tokenManager.isInitialized) {
            val fastEnvProvider: () -> String? = { cachedSessionEnv }
            val coldStartEnvResolver: suspend () -> String? = {
                cachedSessionEnv ?: readPersistedSessionEnvironmentReadOnly()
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
