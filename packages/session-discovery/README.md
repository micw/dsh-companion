# Companion session discovery

The owner-only search remote queries the Companion session index without opening sessions. It accepts a literal query and an optional list of exact workspace directories; workspace filtering is applied by the provider before ranking. Each result identifies one matching raw event and carries a bounded excerpt. The result also reports whether the index was updating during the request; pending updates can leave results incomplete or out of date. This remote does not substitute native full-text search when discovery is unavailable.

The remote does not project transcript anchors. VS Code opens the session through its ordinary Workspace-aware navigation and displays the raw sequence number as a citation, not as a jump target.
