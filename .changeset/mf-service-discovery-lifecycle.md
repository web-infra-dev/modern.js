---
'@modern-js/plugin-module-federation': patch
---

Keep Node and Worker Service ingress responsive when runtime plugin preparation stalls. Discard results from cancelled requests and disposed discovery generations, and delegate shared manifest cancellation to the federation runtime.
Worker requests resolve against the current registration instead of reusing in-flight matches from previous deployments.
