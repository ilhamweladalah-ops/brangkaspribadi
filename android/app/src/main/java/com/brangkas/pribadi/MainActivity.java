package com.brangkas.pribadi;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.webkit.*;
import androidx.webkit.WebViewAssetLoader;
import com.google.android.gms.auth.GoogleAuthUtil;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.Scope;
import java.io.OutputStream;
import java.util.Collections;
import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final int REQ_FILES = 1, REQ_AUTH = 2;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        setContentView(web);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.addJavascriptInterface(new Bridge(), "Android");

        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return loader.shouldInterceptRequest(r.getUrl());
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return !HOST.equals(r.getUrl().getHost()); // hanya halaman milik aplikasi
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                Intent i = new Intent(Intent.ACTION_GET_CONTENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("image/*")
                        .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                startActivityForResult(i, REQ_FILES);
                return true;
            }
        });
        web.loadUrl("https://" + HOST + "/assets/index.html");
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    private void sendToken(String token, String error) {
        runOnUiThread(() -> web.evaluateJavascript(
                "window.onToken(" + quote(token) + "," + quote(error) + ")", null));
    }

    private static String quote(String s) {
        return s == null ? "null" : JSONObject.quote(s);
    }

    private void authorize() {
        AuthorizationRequest request = AuthorizationRequest.builder()
                .setRequestedScopes(Collections.singletonList(
                        new Scope("https://www.googleapis.com/auth/drive.file")))
                .build();
        Identity.getAuthorizationClient(this).authorize(request)
                .addOnSuccessListener(result -> {
                    if (!result.hasResolution()) {
                        sendToken(result.getAccessToken(), "token kosong");
                        return;
                    }
                    PendingIntent pi = result.getPendingIntent();
                    try {
                        startIntentSenderForResult(pi.getIntentSender(), REQ_AUTH, null, 0, 0, 0);
                    } catch (Exception e) {
                        sendToken(null, e.getMessage());
                    }
                })
                .addOnFailureListener(e -> sendToken(null, e.getMessage()));
    }

    @Override
    protected void onActivityResult(int req, int code, Intent data) {
        super.onActivityResult(req, code, data);
        if (req == REQ_AUTH) {
            try {
                AuthorizationResult r = Identity.getAuthorizationClient(this)
                        .getAuthorizationResultFromIntent(data);
                sendToken(r.getAccessToken(), "token kosong");
            } catch (Exception e) {
                sendToken(null, e.getMessage());
            }
        } else if (req == REQ_FILES && fileCallback != null) {
            Uri[] uris = null;
            if (code == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    uris = new Uri[data.getClipData().getItemCount()];
                    for (int i = 0; i < uris.length; i++) uris[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    uris = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(uris);
            fileCallback = null;
        }
    }

    private class Bridge {
        @JavascriptInterface
        public void setBars(String theme) {
            runOnUiThread(() -> {
                boolean light = "light".equals(theme);
                int color = Color.parseColor(light ? "#F5F5F7" : "glass".equals(theme) ? "#141233" : "#0E0F13");
                getWindow().setStatusBarColor(color);
                getWindow().setNavigationBarColor(color);
                getWindow().getDecorView().setSystemUiVisibility(light
                        ? View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : 0);
            });
        }

        @JavascriptInterface
        public void signIn(String staleToken) {
            new Thread(() -> {
                if (!staleToken.isEmpty()) {
                    try {
                        GoogleAuthUtil.clearToken(MainActivity.this, staleToken);
                    } catch (Exception ignored) {
                    }
                }
                runOnUiThread(MainActivity.this::authorize);
            }).start();
        }

        @JavascriptInterface
        public boolean save(String name, String type, String base64) {
            try {
                ContentValues v = new ContentValues();
                v.put(MediaStore.Images.Media.DISPLAY_NAME, name);
                v.put(MediaStore.Images.Media.MIME_TYPE, type);
                v.put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Brangkas");
                Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
                try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                    out.write(Base64.decode(base64, Base64.DEFAULT));
                }
                return true;
            } catch (Exception e) {
                return false;
            }
        }
    }
}
