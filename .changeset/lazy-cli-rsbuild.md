---
'@modern-js/plugin': patch
'@modern-js/app-tools': patch
---

Load Rsbuild-dependent CLI integrations on demand so Bun AOT no longer statically analyzes Rsdoctor's HTML client during production server startup.
