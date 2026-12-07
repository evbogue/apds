# ANProto and Wiredove interoperability

ANBot uses the ANProto signed-message protocol for Git records, social
messages, and signed authorizations. New social messages use Wiredove's
YAML front matter and Markdown body. Git records and signed authorizations
use Wiredove YAML front matter inside the same ANProto envelope. The JSON record container
holds the original signed content string and signature.

| Area | ANBot behavior |
|---|---|
| Verification | Verifies the Ed25519 signature, original UTF-8 content hash, and ID derived from the signature. The signed content limit is 65,536 UTF-8 bytes. |
| Social messages | Posts, replies, and profiles use one author chain. Roots omit `previous`. New replies use `reply` and include `replyto` when the parent author is known. Historical `replyHash` is readable. |
| Legacy ANBot messages | JSON content is rejected. All messages use the Wiredove social format. |
| HTTP gossip | The Wiredove view uses a numeric poll cursor and exchanges the exact signature and content strings. `POST /gossip` looks up author tips, signatures, and content by key or hash. |
| Native sync | ANBot's opaque-cursor poll carries Git and social records. `sync --wiredove` imports social messages through Wiredove HTTP gossip and follows verified same-author links. |
| Media | AndFS manifests and chunks share the same bytes and identifiers. Wiredove reads blocks through `/blobs/<hash>`. Configure `--wiredove-media-origin` when the media host differs from the relay. |
| Publishing | `post --wiredove` sends content and signature and confirms the signature ID through gossip. Attachment upload uses the media host's own API. |
| Policy | Nodes apply moderation and following locally. Git pushes are open; the signed push announcement is the only authorization. |

The HTTP adapter is the interoperable transport. Wiredove's WebSocket
transport, its media upload API, and its browser key storage format are
outside the ANBot implementation.

Use [SPEC.md](SPEC.md) for the protocol contract and [README.md](README.md)
for commands. Run `sh test/wiredove.sh` against a local Wiredove checkout
to check both directions with Wiredove's actual protocol, relay, and feed
clients. Set `WIREDOVE_CHECKOUT` to override the default sibling checkout.
