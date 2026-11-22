package dev.xenon.agent

import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.io.PrintWriter
import java.net.InetAddress
import java.net.ServerSocket
import java.util.regex.Pattern

/**
 * The Xenon Android agent. One long-running instrumentation test that listens on a device port
 * (default 6790, `-e port N`) and answers one JSON command per line with one JSON reply per line.
 *
 * Deliberately small (docs/spec/automation-runtime.md, "Agents"): find, act, app lifecycle,
 * screenshot and device info. Waits, retries and assertions live in the Node runtime, once for
 * both platforms.
 */
@RunWith(AndroidJUnit4::class)
class AgentServer {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val device = UiDevice.getInstance(instrumentation)

    @Test
    fun serve() {
        val port = InstrumentationRegistry.getArguments().getString("port")?.toIntOrNull() ?: 6790
        // Loopback only: the Node reaches it through `adb forward`.
        ServerSocket(port, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            while (true) {
                server.accept().use { socket ->
                    val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                    val writer = PrintWriter(socket.getOutputStream().bufferedWriter(Charsets.UTF_8), true)
                    while (true) {
                        val line = reader.readLine() ?: break
                        writer.println(handle(line).toString())
                    }
                }
            }
        }
    }

    private fun handle(line: String): JSONObject {
        val request = try {
            JSONObject(line)
        } catch (e: Exception) {
            return error(null, "invalid_request", "not JSON: ${e.message}")
        }
        val id = request.opt("id")
        val started = System.nanoTime()
        val reply = try {
            when (val command = request.optString("command")) {
                "info" -> ok(id).apply {
                    put("platform", "android")
                    put("osVersion", Build.VERSION.RELEASE)
                    put("model", Build.MODEL)
                    put("width", device.displayWidth)
                    put("height", device.displayHeight)
                }
                "find" -> find(id, request.getJSONObject("target"))
                "tap" -> tap(id, request)
                "type" -> type(id, request)
                "launchApp" -> launchApp(id, request.getString("appId"))
                "terminateApp" -> {
                    device.executeShellCommand("am force-stop ${request.getString("appId")}")
                    ok(id)
                }
                "currentApp" -> ok(id).put("appId", device.currentPackageName)
                "pressKey" -> pressKey(id, request.getString("key"))
                "screenshot" -> screenshot(id)
                else -> error(id, "unsupported", "unknown command '$command'")
            }
        } catch (e: androidx.test.uiautomator.StaleObjectException) {
            // The element changed between being found and being used (the screen was still
            // settling). The Node runtime retries this like element_not_found.
            error(id, "stale_element", "the element changed before it could be used")
        } catch (e: Exception) {
            error(id, "agent_error", "${e.javaClass.simpleName}: ${e.message}")
        }
        return reply.put("agentMs", (System.nanoTime() - started) / 1_000_000)
    }

    private fun selector(target: JSONObject): BySelector = when {
        target.has("accessibilityId") -> By.desc(target.getString("accessibilityId"))
        target.has("id") -> {
            val id = target.getString("id")
            // A bare id matches in any package: "search" finds "com.android.settings:id/search".
            if (id.contains(":id/")) By.res(id) else By.res(Pattern.compile(".*:id/" + Pattern.quote(id)))
        }
        target.has("text") -> when (val text = target.get("text")) {
            is JSONObject -> By.textContains(text.getString("contains"))
            else -> By.text(text.toString())
        }
        else -> throw IllegalArgumentException("target needs accessibilityId, id or text")
    }

    private fun describe(element: UiObject2): JSONObject {
        val b = element.visibleBounds
        return JSONObject()
            .put("bounds", JSONArray(listOf(b.left, b.top, b.right, b.bottom)))
            .put("text", element.text ?: JSONObject.NULL)
            .put("accessibilityId", element.contentDescription ?: JSONObject.NULL)
            .put("id", element.resourceName ?: JSONObject.NULL)
            .put("className", element.className ?: JSONObject.NULL)
            .put("enabled", element.isEnabled)
    }

    /** No waiting here: the Node runtime polls with its own timeout. */
    private fun find(id: Any?, target: JSONObject): JSONObject {
        val element = device.findObject(selector(target)) ?: return ok(id).put("found", false)
        return ok(id).put("found", true).put("element", describe(element))
    }

    private fun tap(id: Any?, request: JSONObject): JSONObject {
        request.optJSONObject("target")?.let { target ->
            val element = device.findObject(selector(target))
                ?: return error(id, "element_not_found", "no element matches $target")
            // Describe before clicking: the click usually changes the screen, and reading the
            // element afterwards throws StaleObjectException for a tap that already happened.
            val description = describe(element)
            val center = element.visibleCenter
            device.click(center.x, center.y)
            return ok(id).put("element", description)
        }
        val point = request.getJSONObject("point")
        device.click(point.getInt("x"), point.getInt("y"))
        return ok(id)
    }

    private fun type(id: Any?, request: JSONObject): JSONObject {
        val text = request.getString("text")
        val element = request.optJSONObject("target")?.let { device.findObject(selector(it)) }
            ?: device.findObject(By.focused(true))
            ?: return error(id, "element_not_found", "no focused field to type into")
        element.text = text
        return ok(id)
    }

    private fun launchApp(id: Any?, appId: String): JSONObject {
        val context = instrumentation.context
        val intent = context.packageManager.getLaunchIntentForPackage(appId)
            ?: return error(id, "app_not_installed", "$appId has no launchable activity")
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        context.startActivity(intent)
        val shown = device.wait(Until.hasObject(By.pkg(appId).depth(0)), 10_000)
        return if (shown == true) ok(id) else error(id, "timeout", "$appId did not come to the foreground")
    }

    private fun pressKey(id: Any?, key: String): JSONObject {
        val done = when (key) {
            "home" -> device.pressHome()
            "back" -> device.pressBack()
            "enter" -> device.pressEnter()
            "appSwitcher" -> device.pressRecentApps()
            else -> return error(id, "unsupported", "unknown key '$key'")
        }
        // UiDevice returns false when it cannot confirm the key changed the UI (back that only
        // closes the keyboard, home on the home screen): the key was still sent, so report it.
        return ok(id).put("confirmed", done)
    }

    private fun screenshot(id: Any?): JSONObject {
        val bitmap: Bitmap = instrumentation.uiAutomation.takeScreenshot()
            ?: return error(id, "agent_error", "screenshot failed")
        val png = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, png)
        return ok(id).put("png", Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP))
    }

    private fun ok(id: Any?) = JSONObject().put("id", id ?: JSONObject.NULL).put("status", "ok")

    private fun error(id: Any?, code: String, message: String) = JSONObject()
        .put("id", id ?: JSONObject.NULL)
        .put("status", "error")
        .put("code", code)
        .put("message", message)
}
