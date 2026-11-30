package com.cryptopulse.app.telemetry

import android.app.job.JobInfo
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class AndroidTelemetryRemediationTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val capturedEvents = Collections.synchronizedList(mutableListOf<Stage9TelemetryEvent>())

    @Before
    fun setUp() {
        capturedEvents.clear()
        AndroidStage9Observer.resetForTest()
    }

    @After
    fun tearDown() {
        AndroidStage9Observer.resetForTest()
    }

    @Test
    fun d2_environmentNormalizationStandardizesValuesHandlesLegacyMainnetAndFailsClosed() {
        var currentEnv: String? = "demo"
        AndroidStage9Observer.configureForTest(
            listener = { capturedEvents.add(it) },
            environmentProvider = { currentEnv }
        )

        AndroidStage9Observer.recordFcmReceived(
            fcmMessageId = "fcm-demo-1",
            alertId = "alert-demo-1",
            symbol = "BTC/USDT",
            strategyId = "VWAP",
            timeframe = "15m",
            alertType = "TRADE_ALERT",
            hasDataPayload = true
        )
        assertEquals("demo", capturedEvents.last().environment)
        assertTrue(capturedEvents.last().toJsonString().contains("\"environment\":\"demo\""))

        // Canonical realnet
        currentEnv = "REALNET"
        AndroidStage9Observer.recordAlertValidated(
            alertId = "alert-realnet-1",
            symbol = "ETH/USDT",
            strategyId = "Scalper",
            timeframe = "5m",
            passed = true,
            reason = "VALID"
        )
        assertEquals("realnet", capturedEvents.last().environment)
        assertTrue(capturedEvents.last().toJsonString().contains("\"environment\":\"realnet\""))

        // Safe handling of legacy persisted mainnet value -> canonical realnet
        currentEnv = "mainnet"
        AndroidStage9Observer.recordPollReceived(
            alertId = "alert-legacy-mainnet-1",
            symbol = "SOL/USDT",
            strategyId = "Momentum",
            timeframe = "15m"
        )
        assertEquals("realnet", capturedEvents.last().environment)
        assertTrue(capturedEvents.last().toJsonString().contains("\"environment\":\"realnet\""))

        // Missing, blank, infrastructure labels, testnet, and ambiguous aliases MUST become "unknown" (never default to "demo")
        for (invalid in listOf(null, "", "   ", "production", "PRODUCTION", "staging", "testnet", "live", "real", "paper", "sandbox")) {
            currentEnv = invalid
            AndroidStage9Observer.recordDedupDecision(
                alertId = "alert-invalid-${invalid ?: "null"}",
                symbol = "SOL/USDT",
                strategyId = "Momentum",
                timeframe = "15m",
                accepted = true,
                reason = "FIRST_SEEN"
            )
            assertEquals("Failed for input=$invalid", "unknown", capturedEvents.last().environment)
            assertTrue(capturedEvents.last().toJsonString().contains("\"environment\":\"unknown\""))
        }

        // Throwing provider must fail closed to "unknown" without breaking alert flow
        AndroidStage9Observer.configureForTest(
            listener = { capturedEvents.add(it) },
            environmentProvider = { throw IllegalStateException("provider failed") }
        )
        AndroidStage9Observer.recordPollReceived(
            alertId = "alert-throw-1",
            symbol = "SOL/USDT",
            strategyId = "Momentum",
            timeframe = "15m"
        )
        assertEquals("unknown", capturedEvents.last().environment)
    }

    @Test
    fun d1_coldStartResolvesDemoAndRealnetAsynchronouslyInStrictFifoOrderWithoutBlockingCaller() = runBlocking {
        val warmCache = AtomicReference<String?>(null)
        val asyncLookups = AtomicInteger(0)

        AndroidStage9Observer.configureForTest(
            listener = { capturedEvents.add(it) },
            environmentProvider = { warmCache.get() },
            suspendEnvironmentProvider = {
                asyncLookups.incrementAndGet()
                delay(40L) // Simulate local DataStore disk read on cold background FCM wake
                warmCache.set("demo")
                "demo"
            }
        )

        val startMs = System.currentTimeMillis()
        // Emit 3 cold-start burst events immediately before warmCache is populated
        AndroidStage9Observer.recordFcmReceived(
            fcmMessageId = "fcm-cold-1",
            alertId = "alert-cold-1",
            symbol = "HYPE/USDT",
            strategyId = "Momentum",
            timeframe = "1h",
            alertType = "TRADE_ALERT",
            hasDataPayload = true
        )
        AndroidStage9Observer.recordDedupDecision(
            alertId = "alert-cold-1",
            symbol = "HYPE/USDT",
            strategyId = "Momentum",
            timeframe = "1h",
            accepted = true,
            reason = "ACCEPTED_FRESH_TRIGGER"
        )
        AndroidStage9Observer.recordPopupRendered(
            alertId = "alert-cold-1",
            symbol = "HYPE/USDT",
            strategyId = "Momentum",
            timeframe = "1h",
            entryPrice = 67.5,
            stopLossPrice = 65.0,
            takeProfitPrice = 70.0,
            isExecutable = true,
            quantity = 0.37,
            requestedBudget = 25.0,
            effectiveNotional = 24.97
        )
        val callerElapsedMs = System.currentTimeMillis() - startMs

        // Calling thread MUST NOT block waiting for DataStore disk I/O
        assertTrue("Caller elapsed ${callerElapsedMs}ms should stay non-blocking", callerElapsedMs < 35L)

        AndroidStage9Observer.awaitPendingEmissionsForTest()

        assertEquals(3, capturedEvents.size)
        assertEquals(1, asyncLookups.get())
        // Strict FIFO order preserved and all 3 cold-start events carry accurate "demo" metadata
        assertEquals(listOf(1L, 2L, 3L), capturedEvents.map { it.stageSeq })
        assertEquals(listOf("demo", "demo", "demo"), capturedEvents.map { it.environment })
        assertEquals(
            listOf(
                Stage9TelemetryEvent.EventType.FCM_RECEIVED,
                Stage9TelemetryEvent.EventType.DEDUP_DECISION,
                Stage9TelemetryEvent.EventType.POPUP_RENDERED
            ),
            capturedEvents.map { it.eventType }
        )
    }

    @Test
    fun d1_coldStartFailureOrDisconnectedStateFailsClosedToUnknown() = runBlocking {
        AndroidStage9Observer.configureForTest(
            listener = { capturedEvents.add(it) },
            environmentProvider = { null },
            suspendEnvironmentProvider = {
                delay(15L)
                throw IOException("Simulated DataStore read error")
            }
        )

        AndroidStage9Observer.recordFcmReceived(
            fcmMessageId = "fcm-cold-err",
            alertId = "alert-cold-err",
            symbol = "BTC/USDT",
            strategyId = "VWAP",
            timeframe = "15m",
            alertType = "TRADE_ALERT",
            hasDataPayload = true
        )
        AndroidStage9Observer.awaitPendingEmissionsForTest()

        assertEquals(1, capturedEvents.size)
        assertEquals("unknown", capturedEvents[0].environment)
    }

    @Test
    fun jobScheduleSpecEliminatesOverrideDeadlineWhilePreservingNetworkLatencyAndExponentialBackoff() {
        val defaultSpec = TelemetryUploadJobService.createScheduleSpec()
        assertEquals(TelemetryUploadJobService.JOB_ID, defaultSpec.jobId)
        assertEquals(JobInfo.NETWORK_TYPE_ANY, defaultSpec.requiredNetworkType)
        assertEquals(1_500L, defaultSpec.minLatencyMs)
        assertEquals(15_000L, defaultSpec.initialBackoffMs)
        assertEquals(JobInfo.BACKOFF_POLICY_EXPONENTIAL, defaultSpec.backoffPolicy)
        assertNull("overrideDeadline must not be set alongside NETWORK_TYPE_ANY", defaultSpec.overrideDeadlineMs)

        val clampedSpec = TelemetryUploadJobService.createScheduleSpec(
            minLatencyMs = -500L,
            initialBackoffMs = 2_000L
        )
        assertEquals(0L, clampedSpec.minLatencyMs)
        assertEquals(10_000L, clampedSpec.initialBackoffMs)
        assertNull(clampedSpec.overrideDeadlineMs)
    }

    @Test
    fun jobSchedulerDeduplicatesPendingJobDuringAlertBursts() {
        var pending = false
        val scheduledSpecs = mutableListOf<TelemetryUploadJobService.JobScheduleSpec>()

        val firstScheduled = TelemetryUploadJobService.scheduleIfNotPending(
            hasPendingJob = { pending },
            minLatencyMs = 2_000L,
            initialBackoffMs = 15_000L
        ) { spec ->
            scheduledSpecs.add(spec)
            pending = true
        }
        assertTrue(firstScheduled)
        assertEquals(1, scheduledSpecs.size)

        repeat(4) {
            assertFalse(
                TelemetryUploadJobService.scheduleIfNotPending(
                    hasPendingJob = { pending },
                    minLatencyMs = 2_000L,
                    initialBackoffMs = 15_000L
                ) { spec ->
                    scheduledSpecs.add(spec)
                }
            )
        }
        assertEquals(1, scheduledSpecs.size)

        pending = false
        assertTrue(
            TelemetryUploadJobService.scheduleIfNotPending(
                hasPendingJob = { pending },
                minLatencyMs = 2_000L,
                initialBackoffMs = 15_000L
            ) { spec ->
                scheduledSpecs.add(spec)
                pending = true
            }
        )
        assertEquals(2, scheduledSpecs.size)
    }

    @Test
    fun offlinePersistenceRetainsEventsAcrossReloadAndDeliversCleanlyWhenOnline() = runBlocking {
        val queueFile = File(tempFolder.root, "offline_recovery.ndjson")
        val initialStore = AndroidTelemetryQueueStore(queueFile)

        var networkOnline = false
        var uploadedBody: String? = null
        var uploadAttempts = 0

        val okHttp = OkHttpClient.Builder()
            .addInterceptor { chain ->
                uploadAttempts++
                if (!networkOnline) {
                    throw IOException("Simulated device offline")
                }
                val req = chain.request()
                val buf = Buffer()
                req.body?.writeTo(buf)
                uploadedBody = buf.readUtf8()
                Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(202)
                    .message("Accepted")
                    .body("{\"success\":true,\"accepted\":2,\"delivered\":true}".toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()

        val client = AndroidTelemetryClient(
            okHttpClient = okHttp,
            tokenProvider = { "valid-demo-jwt" },
            endpointUrl = "https://crypto-pulse-backend.telangrocks.workers.dev/api/client/telemetry"
        )

        var fakeNow = 2_000_000L
        AndroidStage9Observer.configureForTest(
            store = initialStore,
            telemetryClient = client,
            environmentProvider = { "demo" }
        )
        AndroidStage9Observer.clockMs = { fakeNow }

        assertTrue(
            initialStore.enqueue(
                Stage9TelemetryEvent(
                    stageSeq = 1L,
                    eventType = Stage9TelemetryEvent.EventType.FCM_RECEIVED,
                    status = "PASS",
                    severity = "INFO",
                    environment = AndroidStage9Observer.resolveSessionEnvironmentSuspend(),
                    alertId = "alert_offline_1",
                    fcmMessageId = "fcm_offline_1",
                    symbol = "BTC/USDT",
                    component = "FcmService.onMessageReceived",
                    message = "Offline FCM event"
                )
            )
        )
        assertTrue(
            initialStore.enqueue(
                Stage9TelemetryEvent(
                    stageSeq = 2L,
                    eventType = Stage9TelemetryEvent.EventType.POPUP_RENDERED,
                    status = "PASS",
                    severity = "INFO",
                    environment = AndroidStage9Observer.resolveSessionEnvironmentSuspend(),
                    alertId = "alert_offline_1",
                    symbol = "BTC/USDT",
                    component = "TradeAlertScreen",
                    message = "Offline popup rendered",
                    outputSummary = mapOf("rendered" to true)
                )
            )
        )

        assertFalse(AndroidStage9Observer.flushPendingInternal(initialStore, client))
        assertEquals(1, uploadAttempts)
        assertEquals(2, initialStore.size())
        assertTrue(queueFile.exists() && queueFile.length() > 0L)

        // Simulate app restart / TelemetryUploadJobService reloading persisted disk queue
        val reloadedStore = AndroidTelemetryQueueStore(queueFile)
        assertEquals(2, reloadedStore.size())

        networkOnline = true
        fakeNow += 20_000L
        assertTrue(AndroidStage9Observer.flushPendingInternal(reloadedStore, client))
        assertEquals(2, uploadAttempts)
        assertEquals(0, reloadedStore.size())
        assertTrue(uploadedBody!!.contains("\"alertId\":\"alert_offline_1\""))
        assertTrue(uploadedBody!!.contains("\"environment\":\"demo\""))
        assertTrue(uploadedBody!!.contains("\"eventType\":\"ANDROID_POPUP_RENDERED\""))
    }
}
