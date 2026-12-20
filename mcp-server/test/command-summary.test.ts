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
