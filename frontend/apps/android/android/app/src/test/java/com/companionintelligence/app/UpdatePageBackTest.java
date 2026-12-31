package com.companionintelligence.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class UpdatePageBackTest {
    private static final String UPDATE_PAGE = "https://localhost/webview-update.html";

    @Test
    public void back_leaves_the_app_on_the_update_page_and_is_capacitors_on_every_other_page() {
        ComponentActivity activity = Robolectric.buildActivity(ComponentActivity.class).setup().get();
        List<String> handled = new ArrayList<>();
        String[] page = { UPDATE_PAGE };
        // What @capacitor/app adds while the bridge loads.
        activity.getOnBackPressedDispatcher().addCallback(activity, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                handled.add("capacitor");
            }
        });
        UpdatePageBack.attach(activity, UPDATE_PAGE, () -> page[0], () -> handled.add("leave"));

        activity.getOnBackPressedDispatcher().onBackPressed();
        page[0] = "https://localhost/";
        activity.getOnBackPressedDispatcher().onBackPressed();
        page[0] = UPDATE_PAGE;
        activity.getOnBackPressedDispatcher().onBackPressed();

        assertEquals(Arrays.asList("leave", "capacitor", "leave"), handled);
    }

    /** At source level, because Robolectric cannot boot the Capacitor bridge. */
    @Test
    public void the_activity_attaches_it_after_capacitor_and_only_for_an_outdated_WebView() {
        String source = ProjectFiles.read(
                new File(ProjectFiles.appModuleDir(), "src/main/java/com/companionintelligence/app/MainActivity.java"));
        int superOnCreate = source.indexOf("super.onCreate(savedInstanceState);");
        int guard = source.indexOf("!bridge.isMinimumWebViewInstalled()");
        int attach = source.indexOf("UpdatePageBack.attach(");

        assertTrue("MainActivity must attach UpdatePageBack", attach >= 0);
        assertTrue("after super.onCreate, for an outdated WebView only", superOnCreate < guard && guard < attach);
    }
}
