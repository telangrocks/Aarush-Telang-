package com.cryptopulse.app.telemetry

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * OS-scheduled background uploader for persisted Stage 9 Android telemetry events.
 * Uses Android's native `JobScheduler` (API 26+) with `NETWORK_TYPE_ANY` and exponential backoff
 * so failed uploads retry off the main/trading path without extra dependencies.
 */
class TelemetryUploadJobService : JobService() {

    private var activeJob: Job? = null
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onStartJob(params: JobParameters?): Boolean {
        activeJob = serviceScope.launch {
            val drainedCleanly = try {
                AndroidStage9Observer.flushPendingSync()
            } catch (_: Throwable) {
                false
            }
            // If backlog still needs retry (e.g. network or auth transiently unavailable), reschedule with backoff
            try {
                jobFinished(params, !drainedCleanly)
            } catch (_: Throwable) {
                // Service may already be stopped
            }
        }
        return true
    }

    override fun onStopJob(params: JobParameters?): Boolean {
        activeJob?.cancel()
        return AndroidStage9Observer.pendingCount() > 0
    }

    override fun onDestroy() {
        super.onDestroy()
        serviceScope.cancel()
    }

    internal data class JobScheduleSpec(
        val jobId: Int,
        val requiredNetworkType: Int,
        val minLatencyMs: Long,
        val initialBackoffMs: Long,
        val backoffPolicy: Int,
        val overrideDeadlineMs: Long? = null
    )

    companion object {
        internal const val JOB_ID = 9091

        internal fun createScheduleSpec(
            minLatencyMs: Long = 1_500L,
            initialBackoffMs: Long = 15_000L
        ): JobScheduleSpec = JobScheduleSpec(
            jobId = JOB_ID,
            requiredNetworkType = JobInfo.NETWORK_TYPE_ANY,
            minLatencyMs = minLatencyMs.coerceAtLeast(0L),
            initialBackoffMs = initialBackoffMs.coerceAtLeast(10_000L),
            backoffPolicy = JobInfo.BACKOFF_POLICY_EXPONENTIAL,
            overrideDeadlineMs = null
        )

        internal fun scheduleIfNotPending(
            hasPendingJob: () -> Boolean,
            minLatencyMs: Long = 1_500L,
            initialBackoffMs: Long = 15_000L,
            enqueue: (JobScheduleSpec) -> Unit
        ): Boolean {
            if (hasPendingJob()) return false
            enqueue(createScheduleSpec(minLatencyMs, initialBackoffMs))
            return true
        }

        fun schedule(context: Context, minLatencyMs: Long = 1_500L, initialBackoffMs: Long = 15_000L) {
            try {
                val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return
                scheduleIfNotPending(
                    hasPendingJob = { scheduler.getPendingJob(JOB_ID) != null },
                    minLatencyMs = minLatencyMs,
                    initialBackoffMs = initialBackoffMs
                ) { spec ->
                    val component = ComponentName(context, TelemetryUploadJobService::class.java)
                    val info = JobInfo.Builder(spec.jobId, component)
                        .setRequiredNetworkType(spec.requiredNetworkType)
                        .setMinimumLatency(spec.minLatencyMs)
                        .setBackoffCriteria(spec.initialBackoffMs, spec.backoffPolicy)
                        .build()
                    scheduler.schedule(info)
                }
            } catch (_: Throwable) {
                // Strictly fail-open: never impact foreground app startup or alert UX
            }
        }
    }
}
