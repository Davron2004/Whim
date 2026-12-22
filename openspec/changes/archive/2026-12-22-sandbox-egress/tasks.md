## 1. Runtime page

- [x] 1.1 Script seal in the loader, with the fail-closed check; `withoutScriptSeal` for tests
- [x] 1.2 Desktop egress suite in the full gate, each protection with a control

## 2. Android

- [x] 2.1 Dead proxy, applied before any page loads
- [x] 2.2 The page served with `Connection-Allowlist: ()`
- [x] 2.3 Static guard over both, mutating the real files

## 3. Proof

- [x] 3.1 Every variant and its siblings measured on the Android emulator before and after
- [x] 3.2 Clean release build: the launcher opens and a seeded mini-app runs contained

## 4. Owner

- [x] 4.1 `invariants/` patch applied with the owner's approval
- [x] 4.2 Owner's ruling on WebViews that ignore the header recorded in #92

Measuring the host-name paths on iOS is separate work, listed as not covered in #92.
