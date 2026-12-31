# Companion session discovery

## Sidebar activity

`companionSessionDiscovery/activeJobs` is an owner-only stream with global access and no request arguments. Each frame replaces the entire set of `{ sessionId: string, count: number }` rows. Only directly owned `running` and `stopping` jobs count. Missing sessions have zero jobs; `[]` clears every badge. Counts do not roll up to parents or include unowned jobs.

Each open or reconnect subscribes once to registry events before reading the live agents and their visible jobs. Lifecycle changes refresh affected owners in 100 ms batches; unchanged counts, output and progress do not produce frames. Cancellation releases the subscription and any pending timer. No job details or output are sent.

## Search

The owner-only search remote queries the Companion session index without opening sessions. It accepts a literal query and an optional list of exact workspace directories; the provider filters by workspace and sidebar visibility before ranking. As in DSH, side conversations and subagents are hidden, while rewind children and ordinary forks remain visible even with a recorded parent. Each result identifies one matching raw event and carries a bounded excerpt. The result also reports whether the index was updating during the request; pending updates can leave results incomplete or out of date. This remote does not substitute native full-text search when discovery is unavailable.

The remote does not project transcript anchors. VS Code opens the session through its ordinary Workspace-aware navigation and displays the raw sequence number as a citation, not as a jump target.
