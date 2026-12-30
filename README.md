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

Floway listens on <http://localhost:8788>, and data persists in the
`floway-data` volume.

### Podman/systemd

Ask your agent or follow the [deployment guide](docker/systemd/README.md) yourself
to run Floway as a systemd service with Podman.

## Usage

Leave the email or username blank and use `ADMIN_KEY` as the password to sign in
as the default administrator.

Add an upstream under **Providers → Upstreams**, then create a key under
**Services → API keys**. Use the API key in your client code or configure your
agents to use Floway as a provider through **Agent Setup**.

An agent can also inspect Floway itself through a read-only MCP server at
`/api/mcp`: the upstreams you can view, your recorded requests, and usage.
Authenticate with one of your API keys:

```bash
claude mcp add --transport http floway https://floway.example.com/api/mcp \
  --header "Authorization: Bearer <API key>"
```

## Development

```bash
pnpm install
pnpm run dev:node
```

Open <http://127.0.0.1:8788>. When `ADMIN_KEY` is unset in local development,
leave both the email or username and password blank to sign in as the default
administrator.

## License

MIT

## Sponsors

<a href="https://memoh.net/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/sponsor-memoh-dark.svg">
    <img alt="Memoh — give your agent a cloud computer" src=".github/assets/sponsor-memoh-light.svg" width="100%">
  </picture>
</a>
