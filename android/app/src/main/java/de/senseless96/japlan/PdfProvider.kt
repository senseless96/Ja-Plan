package de.senseless96.japlan

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

// Gibt geladene PDFs nur zum Lesen an die PDF-App weiter: content://<Paket>.pdf/<id>/<Name>
class PdfProvider : ContentProvider() {
    private fun file(uri: Uri): File {
        val id = uri.pathSegments.firstOrNull()?.takeIf { ID.matches(it) } ?: throw FileNotFoundException()
        return File(File(context!!.cacheDir, "pdf"), "$id.pdf")
    }

    override fun onCreate() = true
    override fun getType(uri: Uri) = "application/pdf"
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
        ParcelFileDescriptor.open(file(uri), ParcelFileDescriptor.MODE_READ_ONLY)

    override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, order: String?): Cursor {
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return MatrixCursor(columns).apply {
            addRow(columns.map {
                when (it) {
                    OpenableColumns.DISPLAY_NAME -> uri.pathSegments.getOrNull(1) ?: "Angebot.pdf"
                    OpenableColumns.SIZE -> file(uri).length()
                    else -> null
                }
            })
        }
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, args: Array<String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?) = 0

    companion object {
        val ID = Regex("[a-f0-9-]{36}")
    }
}
