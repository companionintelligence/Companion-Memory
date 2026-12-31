package com.companionintelligence.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.content.pm.FeatureInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/**
 * The source manifest is only half the story: what ships is the merged manifest, and
 * a library manifest can subtract from it -- {@code tools:node="remove"} on a
 * {@code <uses-permission>} is a real and common thing for a dependency to do, usually
 * to make its own Play submission simpler. This module pulls in seventeen Capacitor and
 * Cordova library modules, none of them ours.
 *
 * <p>{@link AndroidManifestContractTest} asserts the app *asks* for its permissions;
 * this asserts the merger did not quietly drop one on the way to the APK.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class MergedManifestPermissionsTest {

    @Test
    public void every_permission_the_app_declares_survives_manifest_merging() throws Exception {
        Application application = RuntimeEnvironment.getApplication();
        PackageInfo packageInfo = application
            .getPackageManager()
            .getPackageInfo(application.getPackageName(), PackageManager.GET_PERMISSIONS);

        assertNotNull(
            "The merged manifest requests no permissions at all, which cannot be right for this app.",
            packageInfo.requestedPermissions
        );
        List<String> merged = Arrays.asList(packageInfo.requestedPermissions);

        List<String> dropped = new ArrayList<>();
        for (String declared : SourceManifest.declaredPermissions()) {
            if (!merged.contains(declared)) {
                dropped.add(declared);
            }
        }

        assertTrue(
            "app/src/main/AndroidManifest.xml declares these permissions but the MERGED manifest does not "
                + "request them: " + dropped + ". A library manifest most likely removed them with "
                + "tools:node=\"remove\". Merged set was: " + merged,
            dropped.isEmpty()
        );
    }

    /** People copy this list into Google's forms, so it has to be the one that ships. */
    @Test
    public void the_health_declaration_lists_the_permissions_of_the_merged_manifest() throws Exception {
        Application application = RuntimeEnvironment.getApplication();
        PackageInfo packageInfo = application
            .getPackageManager()
            .getPackageInfo(application.getPackageName(), PackageManager.GET_PERMISSIONS);
        Set<String> merged = new TreeSet<>();
        for (String permission : packageInfo.requestedPermissions) {
            if (!permission.startsWith(application.getPackageName())) {
                merged.add(permission.replace("android.permission.", ""));
            }
        }

        String declaration = ProjectFiles.read(ProjectFiles.inRepo("frontend/apps/android/GOOGLE_HEALTH_DECLARATION.md"));
        int start = declaration.indexOf("**Android permission surface");
        String table = declaration.substring(start, declaration.indexOf("permissions, that is the complete list", start));
        Set<String> declared = new TreeSet<>();
        Matcher row = Pattern.compile("^\\|.*\\|$", Pattern.MULTILINE).matcher(table);
        while (row.find()) {
            Matcher permission = Pattern.compile("`([^`]+)`").matcher(row.group());
            while (permission.find()) {
                declared.add(permission.group(1));
            }
        }

        assertEquals("GOOGLE_HEALTH_DECLARATION.md, section 3.1", merged, declared);
    }

    @Test
    public void gps_is_not_required_in_the_merged_manifest() throws Exception {
        Application application = RuntimeEnvironment.getApplication();
        PackageInfo packageInfo = application
            .getPackageManager()
            .getPackageInfo(application.getPackageName(), PackageManager.GET_CONFIGURATIONS);

        assertNotNull("The merged manifest must expose its requested hardware features.", packageInfo.reqFeatures);
        FeatureInfo gps = null;
        for (FeatureInfo feature : packageInfo.reqFeatures) {
            if ("android.hardware.location.gps".equals(feature.name)) {
                gps = feature;
                break;
            }
        }

        assertNotNull("The app must declare GPS explicitly to prevent permission-based filtering.", gps);
        assertFalse(
            "The merged manifest must keep GPS optional even when a dependency declares it required.",
            (gps.flags & FeatureInfo.FLAG_REQUIRED) != 0
        );
    }
}
