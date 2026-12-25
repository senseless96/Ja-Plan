package de.senseless96.japlan

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.Toast

class MainActivity : Activity() {
    private lateinit var web: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var backup: String? = null
    private var dialog: AlertDialog? = null
    private val prefs by lazy { getSharedPreferences("ja-plan", MODE_PRIVATE) }
    private val server get() = prefs.getString("server", "") ?: ""

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.addJavascriptInterface(Bridge(), "JaPlanApp")
        web.webViewClient = object : WebViewClient() {
            // Nur der eigene Server bleibt in der App, alles andere öffnet der Browser
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val target = request.url
                val own = Uri.parse(server)
                // Gleicher Rechnername genügt (z. B. Umleitung von http auf https oder anderer Port),
                // aber nie von https zurück auf http
                val web = target.scheme == "https" || (target.scheme == "http" && own.scheme == "http")
                if (web && target.host.equals(own.host, ignoreCase = true)) return false
                try { startActivity(Intent(Intent.ACTION_VIEW, target)) } catch (_: ActivityNotFoundException) {}
                return true
            }
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) askServer("Der Server ist nicht erreichbar. Seid ihr im WLAN oder mit Tailscale verbunden?")
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    startActivityForResult(Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), PICK)
                    true
                } catch (_: ActivityNotFoundException) {
                    fileCallback = null
                    false
                }
            }
        }
        if (server.isEmpty()) askServer(null) else web.loadUrl(server)
    }

    private fun askServer(message: String?) {
        if (dialog?.isShowing == true || isFinishing) return
        val input = EditText(this)
        input.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        input.hint = "z. B. 192.168.178.20:3000"
        input.setText(server)
        dialog = AlertDialog.Builder(this)
            .setTitle("Adresse eures Servers")
            .setMessage(message)
            .setView(input)
            .setCancelable(server.isNotEmpty())
            .setPositiveButton("Verbinden") { _, _ ->
                var url = input.text.toString().trim().trimEnd('/')
                // Ohne Angabe: http für IP-Adressen und Heimnetz-Namen, https für Domains
                if (url.isNotEmpty() && !url.contains("://")) {
                    val host = url.substringBefore('/').substringBefore(':')
                    val local = host.all { it.isDigit() || it == '.' } || !host.contains('.') || host.endsWith(".local")
                    url = (if (local) "http://" else "https://") + url
                }
                if (Uri.parse(url).host.isNullOrEmpty()) {
                    dialog = null
                    web.post { askServer("Bitte eine gültige Adresse eingeben.") }
                } else {
                    prefs.edit().putString("server", url).apply()
                    web.loadUrl(url)
                }
            }
            .show()
    }

    inner class Bridge {
        @JavascriptInterface
        fun changeServer() = runOnUiThread { askServer(null) }

        @JavascriptInterface
        fun saveBackup(json: String) = runOnUiThread {
            backup = json
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/json").putExtra(Intent.EXTRA_TITLE, "ja-plan-sicherung.json")
            startActivityForResult(intent, SAVE)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        val uri = if (resultCode == RESULT_OK) data?.data else null
        if (requestCode == PICK) {
            fileCallback?.onReceiveValue(uri?.let { arrayOf(it) })
            fileCallback = null
        }
        if (requestCode == SAVE && uri != null) {
            val ok = runCatching { contentResolver.openOutputStream(uri)!!.use { it.write(backup!!.toByteArray()) } }.isSuccess
            Toast.makeText(this, if (ok) "Sicherung gespeichert" else "Speichern hat nicht geklappt", Toast.LENGTH_SHORT).show()
        }
    }

    // Zurück-Taste: erst offenes Fenster schließen, dann Seite zurück, dann App verlassen
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        web.evaluateJavascript("(()=>{const d=document.querySelector('dialog[open]');if(d){d.close();return true}return false})()") {
            if (it != "true") {
                if (web.canGoBack()) web.goBack() else finish()
            }
        }
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    private companion object {
        const val PICK = 1
        const val SAVE = 2
    }
}
