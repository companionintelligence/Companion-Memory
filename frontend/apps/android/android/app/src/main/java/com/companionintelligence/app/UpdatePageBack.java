package com.companionintelligence.app;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import java.util.function.Supplier;

/**
 * Makes Back leave the app on the page for an outdated WebView ({@code errorPath} in capacitor.config.ts).
 *
 * <p>{@code @capacitor/app} takes every Back and does nothing with it when no page listens and there is no
 * page to go back to. That page cannot listen: a WebView from before Chrome 80 cannot read Capacitor's own
 * bridge script, so there is no {@code window.Capacitor} in it. Every other page keeps Capacitor's handling.
 */
final class UpdatePageBack {
    private UpdatePageBack() {}

    /** Call after {@code super.onCreate}: the callback added last is asked first. */
    static void attach(ComponentActivity activity, String updatePage, Supplier<String> currentPage, Runnable leave) {
        activity.getOnBackPressedDispatcher().addCallback(activity, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (updatePage.equals(currentPage.get())) {
                    leave.run();
                    return;
                }
                setEnabled(false);
                activity.getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });
    }
}
