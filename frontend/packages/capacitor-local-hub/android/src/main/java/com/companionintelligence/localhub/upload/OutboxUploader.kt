package com.companionintelligence.localhub.upload

import com.companionintelligence.localhub.OutboxQueue
import com.companionintelligence.localhub.location.PositionRecordJson
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** One HTTP exchange with the appliance. `status` is null when no response arrived at all. */
data class UploadResponse(val status: Int?, val error: String? = null, val body: String? = null) {
    val ok: Boolean get() = status != null && status in 200..299
}

/** POSTs a JSON body to the appliance with the API key. Behind an interface for the tests. */
fun interface UploadTransport {
    fun postJson(url: String, apiKey: String, body: String): UploadResponse
}

/**
 * Whether the appliance still owes processing for rows that were uploaded. Persisted, because
 * the process that uploaded them can die before the finish call goes out.
 */
interface IngestFinishDebt {
    fun isOwed(): Boolean
    fun setOwed(owed: Boolean)
}

/**
 * Sends the positions waiting in the outbox to the appliance without the app being open.
 *
 * The same contract as the web flusher (`flushOutbox` in `@ci/common`'s `outboxFlush.ts`),
 * narrowed to the one kind native code produces:
 *
 * - **Only rows stamped for the session being sent under** ([OutboxOwnerStamp]). Rows from
 *   another account or another appliance stay put for the app to deal with.
 * - **[BATCH_SIZE] rows to a request**, refused ones retried on their own; see [sendBatch].
 * - **A row leaves the queue only after the appliance accepted it.** A 4xx that waiting
 *   cannot fix (see [isPermanent]) parks the row in `needs_attention`, where the app shows it.
 * - **Transient failures cost no attempts.** The phone is often out of reach of its
 *   appliance (away from home, no tunnel); counting those would park every fix of a trip in
 *   `needs_attention` within minutes. The caller retries the whole drain later instead.
 * - **Then `POST /api/v1/ingest/finish`**, because `/api/v1/positions` stores rows without
 *   reverse geocoding or location estimates and leaves asking for them to the client.
 *
 * Both sides may drain at once when the app is open; the appliance drops a position whose
 * timestamp it already holds, so a row sent twice is stored once.
 */
class OutboxUploader(
    private val outbox: OutboxQueue,
    private val transport: UploadTransport,
    private val finishDebt: IngestFinishDebt,
    /** True once Android has ended the job: a long queue outlasts one job, and the next carries on. */
    private val isStopped: () -> Boolean = { false },
) {
    sealed class Outcome {
        /** Everything sendable went out (possibly nothing), and no processing is owed. */
        data class Done(val sent: Int) : Outcome()
        /** The appliance could not be reached or was unwell; try the whole drain again later. */
        data class RetryLater(val sent: Int, val reason: String) : Outcome()
    }

    private var sent = 0
    private var refusedInARow = 0

    fun drain(origin: String, apiKey: String): Outcome {
        val base = origin.trimEnd('/')
        val stamp = OutboxOwnerStamp.of(base, apiKey)
        val send = { body: String -> transport.postJson("$base$POSITIONS_PATH", apiKey, body) }
        sent = 0
        refusedInARow = 0

        // A page at a time, oldest first, until a page comes back empty. New fixes get a higher
        // seq, so ones the tracker queues while this runs are picked up by a later page.
        var after = 0L
        while (true) {
            val page = outbox.list(STATUS_PENDING, PAGE_SIZE, after)
            after = page.lastOrNull()?.seq ?: break
            val mine = page.filter { it.kind == PositionRecordJson.OUTBOX_KIND && it.owner == stamp }
            for (chunk in mine.chunked(BATCH_SIZE)) {
                val rows = chunk.mapNotNull { row -> outbox.get(row.id)?.payload?.let { Row(row.id, it) } }
                sendBatch(rows, send)?.let { return Outcome.RetryLater(sent, it) }
            }
        }

        if (finishDebt.isOwed()) {
            val body = JSONObject().put("stages", JSONArray(FINISH_STAGES)).toString()
            val response = transport.postJson("$base$INGEST_FINISH_PATH", apiKey, body)
            when {
                // A permanent refusal will not change by asking again; drop the debt rather
                // than retry it forever. The rows are stored either way.
                response.ok || isPermanent(response.status) -> finishDebt.setOwed(false)
                else -> return Outcome.RetryLater(sent, "ingest finish: ${describe(response)}")
            }
        }
        return Outcome.Done(sent)
    }

    private class Row(val id: String, val payload: String)

    /**
     * Sends [rows] as one request and settles each. Returns why the drain should stop, or null
     * to carry on.
     *
     * The appliance answers 201 even when it stored nothing, with what it refused listed in
     * `rejected`, so the status alone never removes a row. One bad record can fail a whole
     * batch, so what a batch was refused goes again a row at a time and only a row refused on
     * its own is held against it.
     */
    private fun sendBatch(rows: List<Row>, send: (String) -> UploadResponse): String? {
        if (rows.isEmpty()) {
            return null
        }
        if (isStopped()) {
            return "the job was stopped"
        }
        // Which row each record came from, to read `rejected` back by record index.
        val rowOfRecord = mutableListOf<Row>()
        val body = if (rows.size == 1) {
            rows[0].payload
        } else {
            merge(rows, rowOfRecord) ?: return sendEach(rows, send)
        }
        val response = send(body)
        if (!response.ok) {
            return when {
                !isPermanent(response.status) -> describe(response)
                rows.size > 1 -> sendEach(rows, send)
                else -> {
                    outbox.recordFailedAttempt(rows[0].id, describe(response), permanent = true)
                    null
                }
            }
        }

        val reasons = rejections(response.body)
        val refused = if (rows.size == 1) {
            if (reasons.isEmpty()) emptySet() else setOf(rows[0])
        } else {
            val named = reasons.keys.map { rowOfRecord.getOrNull(it) }
            // A refusal that names no row of ours could be any of them: keep them all.
            if (null in named) rows.toSet() else named.filterNotNull().toSet()
        }
        val accepted = rows.filter { it !in refused }
        if (accepted.isNotEmpty()) {
            // Debt first, so it survives a crash between the two writes.
            finishDebt.setOwed(true)
            outbox.deleteMany(accepted.map { it.id })
            sent += accepted.size
            refusedInARow = 0
        }
        if (refused.isEmpty()) {
            return null
        }
        if (rows.size > 1) {
            return sendEach(rows.filter { it in refused }, send)
        }
        // Not permanent: the appliance also refuses this way while its database is away. Then
        // every row would be, so a few in a row end the drain before they all lose an attempt.
        val reason = reasons.values.first()
        outbox.recordFailedAttempt(rows[0].id, reason, permanent = false)
        refusedInARow += 1
        return if (refusedInARow >= MAX_REFUSED_IN_A_ROW) "refused: $reason" else null
    }

    private fun sendEach(rows: List<Row>, send: (String) -> UploadResponse): String? =
        rows.firstNotNullOfOrNull { sendBatch(listOf(it), send) }

    /** One envelope holding every row's records, or null when a payload is not such an envelope. */
    private fun merge(rows: List<Row>, rowOfRecord: MutableList<Row>): String? {
        val merged = JSONArray()
        for (row in rows) {
            val records = try {
                JSONObject(row.payload).optJSONArray("records")
            } catch (e: JSONException) {
                null
            } ?: return null
            for (index in 0 until records.length()) {
                merged.put(records.get(index))
                rowOfRecord += row
            }
        }
        return JSONObject().put("records", merged).toString()
    }

    /** `rejected` from the appliance's answer: the reason by record index. */
    private fun rejections(body: String?): Map<Int, String> {
        val rejected = try {
            body?.let { JSONObject(it).optJSONArray("rejected") }
        } catch (e: JSONException) {
            null
        } ?: return emptyMap()
        return (0 until rejected.length()).mapNotNull { rejected.optJSONObject(it) }
            .associate { it.optInt("index", -1) to it.optString("reason", "refused by Memory") }
    }

    companion object {
        const val POSITIONS_PATH = "/api/v1/positions"
        const val INGEST_FINISH_PATH = "/api/v1/ingest/finish"

        /** `POSITION_FINISH_STAGES` in `outboxFlush.ts`, in the appliance's canonical order. */
        val FINISH_STAGES = listOf("reverse_position", "estimate_locations")

        private const val STATUS_PENDING = "pending"
        internal const val PAGE_SIZE = 500

        /** `POSITION_BATCH_SIZE` in `outboxFlush.ts`: some 40 KB a request. */
        internal const val BATCH_SIZE = 100

        /** `MAX_REFUSED_IN_A_ROW` in `outboxFlush.ts`. */
        internal const val MAX_REFUSED_IN_A_ROW = 3

        /** `RETRYABLE_CLIENT_STATUSES` in `outboxFlush.ts`; 409 added for a finish already running. */
        private val RETRYABLE_CLIENT_STATUSES = setOf(401, 403, 408, 409, 425, 429)

        /** `isPermanentFlushFailure`: a 4xx outside the retryable set. No response is transient. */
        fun isPermanent(status: Int?): Boolean =
            status != null && status in 400..499 && status !in RETRYABLE_CLIENT_STATUSES

        private fun describe(response: UploadResponse): String =
            response.error ?: "HTTP ${response.status}"
    }
}
