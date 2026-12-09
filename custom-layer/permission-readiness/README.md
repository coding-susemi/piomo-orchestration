# Permission request readiness

Fixes a registration race in senpi 2026.11.10-2. Path identity is asynchronous:
`PermissionService.ask` can yield before it registers a permission request.
The caller inspected the pending list immediately and then awaited a reply to
a prompt it never displayed.

The delta waits for either the matching `permission_asked` event or completion
of the original decision. It subscribes before yielding, matches both request
and session, and releases the listener. Allow, deny, user choice and headless
refusal retain their existing policies. It does not grant permissions.

The source is preserved here, separately from installed files. Apply covers the
SDK module and both shipped bundle copies. Unknown anchors are refused. Original
bytes remain in adjacent `.bak-permission-readiness` files. Existing processes
retain their already loaded code; a file patch alone cannot resume their waits.

```powershell
$env:SENPI_TEST_ROOT = 'C:/Users/USER/.bun/install/global/node_modules/@code-yeongyu/senpi'
$env:PERMISSION_BASELINE = '1'
node --max-old-space-size=512 --test custom-layer/permission-readiness/readiness.test.mjs
Remove-Item Env:PERMISSION_BASELINE
node --max-old-space-size=512 --test custom-layer/permission-readiness/readiness.test.mjs
node custom-layer/permission-readiness/patch.mjs --senpi-root $env:SENPI_TEST_ROOT --check
node custom-layer/permission-readiness/patch.mjs --senpi-root $env:SENPI_TEST_ROOT --apply
```

Before reapplying after an official update, run the baseline behavioral probe
against the unmodified official files. If asynchronous ask and headless refusal
both pass there, retire this delta rather than forcing old anchors onto new code.
Do not interpret fixture success as a live worker recovery.

The second delta shares the live parent-session registry between the CLI bundle
and the SDK module in the same process. Previously each copy had its own Map:
the SDK could not find a live full-access parent and treated its child as an
orphan requiring approval on every tool call. Both copies now use the same
process-local Symbol registry. This does not change the rules for an actual
orphan, delegated-origin child, explicit ask, or explicit deny.

`inheritance.test.mjs` covers cross-copy default and named full-access inheritance,
named ask, actual orphan and delegated child. Together with the readiness tests,
9 tests passed. Both changed installed files passed `node --check`.
Live verification: a fresh CLI parent spawned native explore child st_01a1d106,
which completed two real reads in 17.19 seconds without an approval prompt.
The parent compared the returned contents with both files. Recovery records are
under `.omo/research/permission-readiness-restarts-20261112/` in the scratch workspace.
This is permission-flow verification, not completion of the product tasks.

Runtime evidence:
`C:/Users/USER/orca/projects/기타 작업/.omo/research/child-first-tool-fresh-window-20261112/RUNTIME-CAUSE.json`.
At capture time these source files and tests are local, uncommitted and unpushed.
