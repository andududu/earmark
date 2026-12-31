import fs from "node:fs";
import path from "node:path";
export function prepareMenuBundle(root: string): {
    bundle: string;
    executable: string;
    link: string;
} {
    const bundle = path.join(root, "EarmarkMenuBar.app");
    const contents = path.join(bundle, "Contents");
    const executable = path.join(contents, "MacOS", "EarmarkMenuBar");
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>dev.earmark.menubar</string>
  <key>CFBundleName</key><string>Earmark</string>
  <key>CFBundleExecutable</key><string>EarmarkMenuBar</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Earmark uses the microphone only while you dictate in Resident's chat.</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
`);
    return { bundle, executable, link: path.join(root, "EarmarkMenuBar") };
}
export function linkMenuBundle(link: string, executable: string): void {
    const temporary = `${link}.${process.pid}.tmp`;
    try {
        fs.symlinkSync(path.relative(path.dirname(link), executable), temporary);
        fs.renameSync(temporary, link);
    }
    finally {
        fs.rmSync(temporary, { force: true });
    }
}
