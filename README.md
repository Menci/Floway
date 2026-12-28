<h1 align="center">
  <img src="web/app/src/assets/floway-blue.svg" alt="Floway logo" width="120" height="120"><br>
  Floway
</h1>

Floway is a self-hosted LLM API gateway for coding agents and API clients,
with a web dashboard. It connects GitHub Copilot, ChatGPT, Claude.ai,
Moonshot AI, Azure AI, custom HTTP upstreams, and Ollama through OpenAI,
Anthropic, and Gemini-compatible APIs.

## Deployment

### Cloudflare Workers

Ask your agent or follow the
[$deploy-to-cloudflare](.agents/skills/deploy-to-cloudflare/SKILL.md) skill yourself
to configure and deploy Floway to your Cloudflare account.

### Docker

```bash
git clone https://github.com/Menci/Floway.git
cd Floway
ADMIN_KEY='replace-with-a-secret' docker compose -f docker/docker-compose.yml up --build -d
```

Open <http://localhost:8788>, leave the username blank, and sign in with
`ADMIN_KEY`. Data persists in the `floway-data` volume.

### Podman/systemd

Ask your agent or follow the [deployment guide](docker/systemd/README.md) yourself
to run Floway as a systemd service with Podman.

### Single sign-on

Floway can sign people in through an OpenID Connect provider next to local
accounts. Create the group new people should join, register
`https://<your-floway-host>/login/callback` as the redirect URI of a
confidential client that signs ID tokens with an asymmetric key, and set:

| Variable | Required | Value |
|---|---|---|
| `OIDC_ENABLED` | Yes | `true` |
| `OIDC_ISSUER` | Yes | Issuer exactly as the provider publishes it |
| `OIDC_CLIENT_ID` | Yes | Client ID |
| `OIDC_CLIENT_SECRET` | Yes | Client secret |
| `OIDC_PUBLIC_ORIGIN` | Yes | `https://<your-floway-host>`, the address people open the dashboard at |
| `OIDC_DEFAULT_GROUP` | Yes | Name of the group; change it here when you rename the group |
| `OIDC_PROVIDER_NAME` | No | Name on the sign-in button; defaults to `SSO` |
| `OIDC_SCOPES` | No | Defaults to `openid profile` |
| `OIDC_SESSION_TTL_HOURS` | No | Lifetime of dashboard sessions opened from now on; defaults to `168` |

The first sign-in creates an ordinary user. Restrict who may sign in at the
provider, and delete the user in Floway when someone leaves: disabling them at
the provider alone does not revoke their API keys. A deleted user is turned away
until an administrator allows them again on the users page, and then starts over
as a new user.

The Node.js server refuses to start on incomplete settings. Cloudflare Workers
reports them on the sign-in page once someone follows the button, and names the
setting in its log.

## Usage

Add an upstream under **Providers → Upstreams**, then create a key under
**Services → API keys**. Use the API key in your client code or configure your
agents to use Floway as a provider through **Agent Setup**.

## Development

```bash
pnpm install
pnpm run dev:node
```

## License

MIT

## Sponsors

<a href="https://memoh.net/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/sponsor-memoh-dark.svg">
    <img alt="Memoh — give your agent a cloud computer" src=".github/assets/sponsor-memoh-light.svg" width="100%">
  </picture>
</a>
