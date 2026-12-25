[中文](0018-detached-host-and-unified-vault.md) | **English**

# 0018 A detached Host and shared provider credentials

S0, S1, S2 and S3a are implemented. S3b needs a separate decision about master keys and existing writers. This decision extends the ownership rules in [ADR 0016](0016-shared-host.en.md) and [ADR 0017](0017-one-protocol-one-ui.en.md).

## Context

One user can have several Spaces. A service home can start with just the CLI and later acquire one or more desktop sources. Making the first desktop profile the credential owner would prevent setup without a desktop and leave same-named references ambiguous. Tying service lifetime to desktop exit would interrupt other clients and scheduled work.

## Implemented decisions

### S0 Offline evidence and runtime authorization

`models`, `config validate` and setup preflight read configuration and published metadata without creating directories, starting services or decrypting secrets. They distinguish structural validity, missing bindings, conflicting sources, pending migration and unverified bindings. The existing `available` flag retains its catalog meaning. At execution the authenticated Host checks the current configuration, slot and generation. Background reads are noninteractive. Valid caller overrides apply to the matching launch. Unsafe reuse returns a configuration conflict. Individual read failures retain their reason while healthy models and history remain accessible.

### S1 Staged runtime

A canonical service home selects a verified runtime per release channel. A manifest digest identifies the files. Launch checks the signature, paths, digests, revocation and lease. The first selection for a version remains stable. Clients read runtime metadata only after negotiating `runtimeMetadataV1`. Discovery and unnegotiated v1 handshakes retain their shape. See the [Host API](../api/host.en.md).

### S2 Client and background lifetimes

Clients authenticate an existing Host first. When absent they use the service manager or detached startup policy. Existing desktop owners and managed services keep control. Ordinary exit releases the client's connections. A `host.release` receipt only registers a reclamation policy. Active work, enabled schedules and remote access can retain the Host. Idle Cores can hibernate. The Host wakes them before an occurrence, and the Core admits and deduplicates the original run.

Explicit shutdown and updates bind to the original request, Host identity and generation. Verify the stop receipt, clean exit and lock release before checking the successor and its runtime. Installation also checks for processes using the old package. Incomplete evidence stays unknown. Pending operations are never replayed automatically. See the [local service contract](../api/local-service.en.md).

Installed clients share one default home. Previous spaces require [explicit offline retirement](../api/host.en.md) before startup. The archive preserves paused schedules and unknown receipts. No runs are replayed. Keychain secrets, subscriptions, Cloud and Remote authorizations remain in their original domains. Explicit development, test and ACP paths remain independent.

### S3a Publishing provider configuration and credentials together

The default domain applies only to the selected service home's shared `config.toml`. Existing project bindings take priority, followed by verified GUI sources. Saving works without a GUI. A single ready source can be mapped explicitly. Multiple ready sources require `--source-id`. A home binding created without a GUI can serve a later single ready source. Ambiguity stops automatic selection. Existing sources and slots stay separate. Subscription, Cloud, Remote and plugin permissions retain their owners.

After negotiating `providerSetupV1` on an authenticated local connection, a single `setup.commit` supplies the original request ID, generation and expected configuration and slot revisions. Under the configuration write lock the Host prepares a draft and stores a separate entry under a fresh request-derived reference. Private records in `host/provider-setups/` contain configuration identity, provider, target digest, scope, reference, slot revision and operation evidence. They contain no secret. After rechecking revisions and ownership the Host publishes by atomically replacing the configuration. Changing the endpoint or protocol requires a new credential.

The Host holds the configuration lock until it persists the completion receipt. On a definite conflict or graceful shutdown before publication, the current owner discards only this request's candidate and records a rejection. A Host that loses ownership stops writing. After restart the original revision proves publication. If the revision has advanced, a prepared key write can also be confirmed by the original provider and its unique request-derived reference. Target and scope checks still apply before use. Insufficient evidence stays `unknown`. Clients query the original receipt without automatic replay. Writers using the configuration lock share its CAS guarantees. External editors can bypass the lock, so a final check detects edits already made before publication.

Background reads are noninteractive. Explicit authorization passes verified default-domain entries directly to credential storage. Pending setup writes block resets. A targeted reset revokes only confirmed missing or damaged entries for the selected source. A global reset after confirmed master key loss revokes all affected bindings. Both preserve historical receipts and slot revisions. Offline checks stop reporting revoked bindings.

Other Spaces, external configuration files and ACP's separate `host-home` cannot borrow the default domain. A separate CLI project state directory does not change the selected service home. See the [CLI and TUI guide](../guides/cli-tui.en.md).

## Decisions reserved for S3b

The signing identity `org.areal.harness.core`, Keychain access requirements and existing platform storage remain unchanged. Retaining the designated requirement or adopting a new Helper ID requires separate approval. This stage does not write `credential-source.json`, introduce `master.key`, switch in place between Keychain and file storage, or import Linux JSON. Before enabling these operations, define how to fence old writers, select one committed generation, verify entries, revoke access, recover after restart and clean up old material. Verify the result in an authorized real upgrade. This decision makes no downgrade or signed installation guarantee.
