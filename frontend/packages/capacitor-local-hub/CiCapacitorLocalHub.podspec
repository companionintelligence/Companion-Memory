require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  # MUST be `Ci` + PascalCase of the unscoped package name, and the file MUST be named
  # `<s.name>.podspec`. `cap sync ios` REGENERATES the `def capacitor_pods` block of
  # ../../apps/ios/ios/App/Podfile from the installed plugins, deriving the pod name
  # from package.json's `name` (`@ci/capacitor-local-hub` -> `CiCapacitorLocalHub`) and
  # the path from node_modules. A hand-written `pod 'CapacitorLocalHub', :path => ...`
  # line does not survive a sync, and CocoaPods then fails with
  # "No podspec found for `CiCapacitorLocalHub`". Renaming here instead of fighting the
  # generator is what makes `cap sync` idempotent.
  s.name = 'CiCapacitorLocalHub'
  s.version = package['version']
  s.summary = package['description']
  # This pod is private and never published to a spec repo -- it's consumed only via the
  # generated `:path =>` entry in ../../apps/ios/ios/App/Podfile (see capacitor_pods
  # there). The license is the repo's PolyForm Noncommercial 1.0.0 (see LICENSE.md);
  # homepage and author are filler for CocoaPods' benefit, not derived from package.json.
  s.license = { :type => 'PolyForm-Noncommercial-1.0.0' }
  s.homepage = 'https://github.com/companionintelligence/CI-Server'
  s.author = 'Lifescope Inc.'
  s.source = { :git => 'https://github.com/companionintelligence/CI-Server.git' }
  s.source_files = 'ios/Sources/**/*.{swift,h,m,c,cc,mm,cpp}'
  # The framework's privacy manifest, in a bundle of its own as CocoaPods recommends.
  s.resource_bundles = { 'CiCapacitorLocalHubPrivacy' => ['ios/PrivacyInfo.xcprivacy'] }
  s.ios.deployment_target = '15.0'
  s.dependency 'Capacitor'
  # Sign-in sheet (`ASWebAuthenticationSession`). A system framework, so this only
  # tells CocoaPods to link it into the pod — it is not a third-party dependency.
  s.frameworks = 'AuthenticationServices', 'BackgroundTasks'
  # swisspol/GCDWebServer -- embedded HTTP server. Only the default 'Core' subspec is
  # needed (plain routing + JSON responses); we don't use the WebDAV/WebUploader
  # subspecs. Pinned to the 3.5.x line (latest tagged release at the time of writing is
  # 3.5.4); bump the constraint if a newer major is verified compatible.
  s.dependency 'GCDWebServer', '~> 3.5'
  # The durable outbox (ios/Sources/LocalHubPlugin/OutboxStore.swift) is encrypted at rest
  # with SQLCipher. This pod compiles SQLCipher's own amalgamated `sqlite3.c` and, because
  # the consuming Podfile uses `use_frameworks!`, exposes it to Swift as a module named
  # `SQLCipher` -- which is what `import SQLCipher` in OutboxStore.swift binds to.
  #
  # Deliberately NOT `s.library = 'sqlite3'` any more. Linking the system SQLite alongside
  # SQLCipher is the classic way to end up with `sqlite3_open_v2` resolving to the OS's
  # unencrypted implementation: it compiles, it runs, and it writes a plaintext database.
  # SQLCipher's own podspec sets `_SQLITE3_H_=1` on the consuming target precisely to keep
  # the system header out; adding the system library back would undo that.
  #
  # 4.9.0 is the newest version on CocoaPods trunk at the time of writing (the Android side
  # is on the separate `net.zetetic:sqlcipher-android` line, currently 4.14.1 -- the two
  # artifacts version independently and do not need to match). Re-verify at build time:
  # this environment has no Mac and cannot run `pod install`.
  s.dependency 'SQLCipher', '~> 4.9'
  # PowerSync's core, for the background replica sync (ReplicaBackgroundSync.swift), which
  # registers it with SQLCipher itself (CiPowerSyncCore.c) because a background launch runs no
  # JavaScript. Same pod and range as @powersync/capacitor, so CocoaPods resolves one copy.
  # @powersync/capacitor ~0.7.0 (the version the shells pin) requires ~> 0.4.12, the same core
  # the Android plugin links, so this follows it. Core 0.5 (plugin 0.8.1+) dropped
  # ps_buckets.target_op, which the app's @powersync/common 1.x still reads after every upload;
  # the shells' brief move to 0.9.4 / core 0.5.3 broke the upload loop on every phone. The
  # replica sync here uses only start / line_text / connection / stop, which 0.4.12 has.
  s.dependency 'powersync-sqlite-core', '~> 0.4.12'
  s.swift_version = '5.1'
end
