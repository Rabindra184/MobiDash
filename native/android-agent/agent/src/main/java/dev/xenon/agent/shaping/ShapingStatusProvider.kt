package dev.xenon.agent.shaping

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Binder

/**
 * One row of shaping status for the Node:
 *
 *   content query --uri content://dev.xenon.agent.shaping/status
 *
 * Guarded twice: the manifest's readPermission (INTERACT_ACROSS_USERS_FULL, which the shell holds)
 * and the caller's uid, which must be root or the shell. It holds counters only, never an address
 * or a host name, and no value contains a comma, so `content query`'s `key=value, ...` output
 * splits cleanly.
 */
class ShapingStatusProvider : ContentProvider() {
    override fun onCreate(): Boolean = true

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor {
        val uid = Binder.getCallingUid()
        if (uid != 0 && uid != SHELL_UID) throw SecurityException("shaping status is for the shell only")
        val c = MatrixCursor(COLUMNS)
        // Read together, under the lock they are written under.
        val (req, state, reason) = Shaping.snapshot()
        c.addRow(
            arrayOf<Any>(
                clean(req),
                clean(state),
                clean(reason),
                clean(Shaping.app),
                clean(Shaping.profile),
                clean(Shaping.shape),
                Shaping.probeMs,
                clean(Shaping.families),
                clean(Shaping.service?.stats() ?: Shaping.stats),
            ),
        )
        return c
    }

    private fun clean(s: String) = s.replace(',', ';').replace('\n', ' ')

    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

    companion object {
        private const val SHELL_UID = 2000
        val COLUMNS = arrayOf("req", "state", "reason", "app", "profile", "shape", "probe_ms", "families", "stats")
    }
}
