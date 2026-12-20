import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanCommandForDisplay,
  summarizeCommandStep,
  unwrapShellCommand,
} from "../../web/src/command-summary.ts";

test("explicit native summaries strip leading Run and preserve proper nouns/acronyms", () => {
  assert.deepEqual(
    summarizeCommandStep("npm test", "Run unit tests"),
    {
      category: "command",
      verb: "Ran",
      summaryText: "unit tests",
      livePhrase: "Running unit tests…",
    },
  );
  assert.equal(
    summarizeCommandStep("npm run build", "Build, preview, test, and install plugin.").summaryText,
    "build, preview, test, and install plugin",
  );
  assert.equal(
    summarizeCommandStep("git status", "Git status check").summaryText,
    "git status check",
  );
  assert.equal(
    summarizeCommandStep("tsc --noEmit", "TypeScript check").summaryText,
    "TypeScript check",
  );
  assert.equal(
    summarizeCommandStep("curl https://api.example.com", "API health check").summaryText,
    "API health check",
  );
  assert.equal(
    summarizeCommandStep("tsc --noEmit", "Running TypeScript check").summaryText,
    "TypeScript check",
  );
});

test("real Pi bash commands produce AGY-style summaries", () => {
  const gitStatusDiff = summarizeCommandStep(
    "cd /c/Users/yyz57/harnesses-orchestrator && git status --short && git diff --stat",
  );
  assert.equal(gitStatusDiff.category, "command");
  assert.equal(gitStatusDiff.verb, "Ran");
  assert.equal(gitStatusDiff.summaryText, "git status and diff check");

  const nodeTest = summarizeCommandStep(
    "cd /c/Users/yyz57/harnesses-orchestrator/mcp-server && node --test test/v070-features.test.ts 2>&1 | tail -120",
  );
  assert.equal(nodeTest.category, "command");
  assert.equal(nodeTest.verb, "Ran");
  assert.equal(nodeTest.summaryText, "tests in v070-features.test.ts");

  const npmTestBuild = summarizeCommandStep(
    "cd /c/Users/yyz57/harnesses-orchestrator && npm test && npm run build",
  );
  assert.equal(npmTestBuild.summaryText, "npm test and build");

  const rustfmt = summarizeCommandStep(
    'cd "c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker" && rustfmt --check --edition 2024 rust/crates/dvda-core/src/updates.rs rust/crates/dvda-desktop/src/updates.rs rust/crates/dvda-desktop/src/app.rs',
  );
  assert.equal(rustfmt.summaryText, "rustfmt check on updates.rs (+1 file)");

  const rg = summarizeCommandStep(
    'cd "c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker" && rg -n "update_release_api_url|update_download_urls" rust/crates/dvda-android/src/api.rs',
  );
  assert.equal(rg.category, "search");
  assert.equal(rg.verb, "Searched");
  assert.match(rg.summaryText || "", /in api\.rs$/);

  const sedSingle = summarizeCommandStep(
    "cd \"c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker\" && sed -n '520,760p' rust/crates/dvda-desktop/src/updates.rs",
  );
  assert.equal(sedSingle.category, "read");
  assert.equal(sedSingle.verb, "Analyzed");
  assert.equal(sedSingle.fileName, "updates.rs");
  assert.equal(sedSingle.lineRange, "#L520-760");

  const sedMulti = summarizeCommandStep(
    "cd \"c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker\" && sed -n '1,80p' rust/crates/dvda-core/src/updates.rs && sed -n '210,390p' rust/crates/dvda-core/src/updates.rs && sed -n '390,540p' rust/crates/dvda-core/src/updates.rs",
  );
  assert.equal(sedMulti.category, "read");
  assert.equal(sedMulti.verb, "Analyzed");
  assert.equal(sedMulti.fileName, "updates.rs");
  assert.equal(sedMulti.lineRange, "#L1-80 (+2)");

  const nlSed = summarizeCommandStep(
    "cd \"c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker\" && nl -ba rust/crates/dvda-core/src/updates.rs | sed -n '378,402p'",
  );
  assert.equal(nlSed.category, "read");
  assert.equal(nlSed.verb, "Analyzed");
  assert.equal(nlSed.fileName, "updates.rs");
  assert.equal(nlSed.lineRange, "#L378-402");

  const tailRead = summarizeCommandStep(
    "cd C:/Users/yyz57/harnesses-orchestrator && tail -80 mcp-server/test/codex-parity.test.ts",
  );
  assert.equal(tailRead.category, "read");
  assert.equal(tailRead.verb, "Analyzed");
  assert.equal(tailRead.fileName, "codex-parity.test.ts");

  const lsFind = summarizeCommandStep(
    'cd "c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker" && ls apps/android/android/app/src 2>/dev/null && find apps/android/android/app/src -maxdepth 3 -type d | head -20',
  );
  assert.equal(lsFind.category, "other");
  assert.equal(lsFind.verb, "Listed");
  assert.equal(lsFind.summaryText, "files in src");

  const pyComment = summarizeCommandStep(
    `cd "c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker" && python - <<'PY'\n# Quick sanity check of balanced braces/parens in the modified Kotlin files.\nfor p in ['a.kt']:\n    pass\nPY`,
  );
  assert.equal(pyComment.category, "command");
  assert.equal(pyComment.verb, "Ran");
  assert.match(pyComment.summaryText || "", /^quick sanity check of balanced braces\/parens/i);

  const pyInline = summarizeCommandStep(
    `cd "c:/Users/yyz57/Documents/Visual Studio Code/DVD-Audio-Maker" && python -c "for p in ['apps/android/android/app/src/main/java/com/dvda/maker/UpdateDownloader.kt','apps/android/android/app/src/main/java/com/dvda/maker/MainActivity.kt']: print(p)"`,
  );
  assert.equal(pyInline.summaryText, "Python script on UpdateDownloader.kt (+1 file)");

  const tscSubshell = summarizeCommandStep(
    `cd /c/Users/yyz57/harnesses-orchestrator/mcp-server && (command -v tsc >/dev/null && tsc --noEmit || echo "no global tsc")`,
  );
  assert.equal(tscSubshell.summaryText, "TypeScript check");

  const verAndTest = summarizeCommandStep(
    "cd /c/Users/yyz57/harnesses-orchestrator && node --version && npm --prefix mcp-server test 2>&1 | tail -60",
  );
  assert.equal(verAndTest.summaryText, "mcp-server tests");
});

test("real Codex Windows pwsh commands unwrap cleanly", () => {
  const selectString = summarizeCommandStep(
    `"C:\\Users\\yyz57\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command "Select-String -Path apps/android/android/app/build.gradle,apps/android/android/settings.gradle -Pattern 'versionName'"`,
  );
  assert.equal(selectString.category, "search");
  assert.equal(selectString.verb, "Searched");
  assert.equal(selectString.summaryText, '"versionName" in build.gradle (+1)');

  const psReadRange = summarizeCommandStep(
    `"C:\\Users\\yyz57\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command '$i=0; Get-Content mcp-server/src/exec.ts | ForEach-Object { $i++; if($i -ge 730 -and $i -le 845){"{0,4}: {1}" -f $i,$_} }'`,
  );
  assert.equal(psReadRange.category, "read");
  assert.equal(psReadRange.verb, "Analyzed");
  assert.equal(psReadRange.fileName, "exec.ts");
  assert.equal(psReadRange.lineRange, "#L730-845");

  const psReadFirst = summarizeCommandStep(
    `"C:\\Users\\yyz57\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command "Get-Content Cargo.toml | Select-Object -First 160"`,
  );
  assert.equal(psReadFirst.category, "read");
  assert.equal(psReadFirst.verb, "Analyzed");
  assert.equal(psReadFirst.fileName, "Cargo.toml");
  assert.equal(psReadFirst.lineRange, "#L1-160");

  const gitShow = summarizeCommandStep(
    `"C:\\Users\\yyz57\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command "git show HEAD:rust/crates/dvda-desktop/src/updates.rs | Select-String -Pattern 'foo'"`,
  );
  assert.equal(gitShow.category, "command");
  assert.equal(gitShow.summaryText, "git show on updates.rs");

  const npmFilter = summarizeCommandStep(
    `"C:\\Users\\yyz57\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command "npm --prefix mcp-server test -- --test-name-pattern='worker_steer|app_steer_job'"`,
  );
  assert.equal(npmFilter.summaryText, "mcp-server tests");

  const rawNpm = summarizeCommandStep("npm test");
  assert.equal(rawNpm.summaryText, "npm tests");
});

test("handles truncated commands and avoids duplicate verbs", () => {
  const truncatedPwsh = summarizeCommandStep(
    `"C:\\Users\\yyz57\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command "Select-String -Path apps/android/android/app/build.gradle,app`,
  );
  assert.equal(truncatedPwsh.category, "search");
  assert.equal(truncatedPwsh.verb, "Searched");

  const unwrapped = unwrapShellCommand(`bash -lc "cd /tmp && git status --short"`);
  assert.equal(unwrapped, "git status --short");

  const display = cleanCommandForDisplay("cd /c/repo && npm test 2>&1 | tail -50");
  assert.equal(display, "npm test");

  const res = summarizeCommandStep("npm test", "Run test suite");
  assert.equal(res.verb, "Ran");
  assert.equal(res.summaryText, "test suite");
  assert.equal(res.livePhrase, "Running test suite…");
});

test("regression: Codex POSIX mixed quotes, sed -i script skipping, regex \\b, and no double ellipsis", () => {
  // #48: Codex PowerShell mixed single/double quoted Get-Content
  const c48 = summarizeCommandStep(
    `"C:\\\\Users\\\\yyz57\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command '$f='"'apps/android/lib/src/services/update_service.dart'; "'$lines=Get-Content -LiteralPath $f; for($a=40;$a -le 190;$a++){ '"'{0,4}:{1}' -f "'$a,$lines[$a-1] }; for($a=300;$a -le 370;$a++){ '"'{0,4}:{1}' -f "'$a,$lines[$a-1] }'`,
  );
  assert.equal(c48.category, "read");
  assert.equal(c48.verb, "Analyzed");
  assert.equal(c48.fileName, "update_service.dart");
  assert.equal(c48.lineRange, "#L40-190");

  // #51: Codex PowerShell mixed quoted Get-Content on updates.rs
  const c51 = summarizeCommandStep(
    `"C:\\\\Users\\\\yyz57\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command '$f='"'rust/crates/dvda-core/src/updates.rs'; "'$lines=Get-Content -LiteralPath $f; for($a=340;$a -le 475;$a++){ '"'{0,4}:{1}' -f "'$a,$lines[$a-1] }'`,
  );
  assert.equal(c51.category, "read");
  assert.equal(c51.fileName, "updates.rs");
  assert.equal(c51.lineRange, "#L340-475");

  // #60: Codex PowerShell mixed quoted multi-command Get-Content
  const c60 = summarizeCommandStep(
    `"C:\\\\Users\\\\yyz57\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command '$p='"'mcp-server/src/jobs.ts'; "'$c=Get-Content $p; $ranges=@(@(280,700)); foreach($r in $ranges){$c[($r[0]-1)..($r[1]-1)]}; Write-Output '"'--- server related ---'; "'$c2=Get-Content mcp-server/src/server.ts; $c2[580..900]; Write-Output '"'--- exec ---'; rg -n \\"useWorktree|prepareResume\\" mcp-server/src/exec.ts"`,
  );
  assert.equal(c60.category, "read");
  assert.equal(c60.fileName, "jobs.ts");

  // #49: Codex PowerShell mixed quoted Select-String
  const c49 = summarizeCommandStep(
    `"C:\\\\Users\\\\yyz57\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command "Select-String -Path rust/crates/dvda-android/src/api.rs -Pattern '"'^pub fn '"' -Context 1,0 | ForEach-Object { \\""'$($_.LineNumber):$($_.Line)" } | Select-Object -First 60'`,
  );
  assert.equal(c49.category, "search");
  assert.equal(c49.verb, "Searched");
  assert.equal(c49.summaryText, '"^pub fn" in api.rs');
  assert.ok(!c49.livePhrase.includes("……"), c49.livePhrase);

  const c49Multi = summarizeCommandStep(
    `"C:\\\\Users\\\\yyz57\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command "Select-String -Path rust/crates/dvda-android/src/api.rs -Pattern '"'^pub fn '"' -Context 1,0 | Select-Object -First 60; Select-String -Path rust/crates/dvda-android/src/api.rs -Pattern '"'#\\[must_use\\]' | Select-Object -First 60"`,
  );
  assert.ok(!c49Multi.livePhrase.includes("……"), c49Multi.livePhrase);

  // #82: sed -i must skip the expression argument and report only edited file(s)
  const c82 = summarizeCommandStep(
    `cd /c/Users/yyz57/harnesses-orchestrator/mcp-server && cat tsconfig.json && sed -i 's/import { OrchestratorServer, type RpcError } from "..\\/src\\/server.ts";/import { OrchestratorServer } from "..\\/src\\/server.ts";/' test/steer.test.ts && grep -n "OrchestratorServer" test/steer.test.ts | head -2`,
  );
  assert.ok(c82.summaryText?.includes("sed edit on steer.test.ts"), c82.summaryText);
  assert.ok(!c82.summaryText?.includes("server.ts"), c82.summaryText);

  // #93 & #97: preserve regex \b inside double-quoted patterns
  const c93 = summarizeCommandStep(
    `cd "c:/repo" && rg -n "DOWNLOAD_ROOT\\b|DOWNLOAD_URL_PREFIX" rust/crates/dvda-core/src/updates.rs`,
  );
  assert.equal(c93.category, "search");
  assert.ok(c93.summaryText?.includes("DOWNLOAD_ROOT\\b"), c93.summaryText);

  const c97 = summarizeCommandStep(
    `cd "c:/repo" && rg -n "\\btotal\\b" rust/crates/dvda-desktop/src/updates.rs | head -30`,
  );
  assert.equal(c97.category, "search");
  assert.ok(c97.summaryText?.includes("\\btotal\\b"), c97.summaryText);

  // #75: no double ellipsis when truncating a summary that already ends with ellipsis
  const c75 = summarizeCommandStep(
    `cd "c:/repo" && rustfmt --check --edition 2021 rust/crates/dvda-android/src/frb_generated.rs && rg -n "update_release_api_url|update_download_urls|very_long_symbol_name" rust/crates/dvda-android/src/api.rs`,
  );
  assert.ok(!c75.summaryText?.includes("……"), c75.summaryText);
});

test("leading shell # comment extraction and fail-safe sanitization guard", () => {
  const bashComment = summarizeCommandStep(
    "# Verify git working tree\ngit status --short",
  );
  assert.equal(bashComment.category, "command");
  assert.equal(bashComment.verb, "Ran");
  assert.equal(bashComment.summaryText, "verify git working tree");

  const pwshComment = summarizeCommandStep(
    `"C:\\\\Program Files\\\\PowerShell\\\\pwsh.exe" -Command "# Check TypeScript build\nnpm run build"`,
  );
  assert.equal(pwshComment.category, "command");
  assert.equal(pwshComment.verb, "Ran");
  assert.equal(pwshComment.summaryText, "check TypeScript build");

  const shebang = summarizeCommandStep(
    "#!/usr/bin/env bash\ngit status --short",
  );
  assert.equal(shebang.summaryText, "git status check");

  const region = summarizeCommandStep("#region test\nnpm test");
  assert.equal(region.summaryText, "npm tests");

  const dirtySed = summarizeCommandStep(`sed -n '1,5p' '";"'`);
  assert.equal(dirtySed.category, "command");
  assert.equal(dirtySed.verb, "Ran");
  assert.ok(!dirtySed.fileName);

  const dirtyGc = summarizeCommandStep(`Get-Content '"""'`);
  assert.equal(dirtyGc.category, "command");
  assert.equal(dirtyGc.verb, "Ran");
  assert.ok(!dirtyGc.fileName);
});
