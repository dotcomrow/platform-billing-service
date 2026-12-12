# Platform billing service

Follow the [Suncoast development standards](https://github.com/dotcomrow/.github/blob/6b73d7db37e1853e8fa85a95fca9cdf63b46e18a/AGENTS.md).

- Run `npm ci` and `npm test` with Node.js 24. Build the container for changes to runtime dependencies or deployment files.
- Publish preview images from the reviewed `prod` branch. The billing sandbox publishes `latest` alongside its immutable `preview-sha-*` tag.
- Keep Directus catalog content and credentials outside Git. Exercise Stripe using the sandbox and keep sandbox subscriptions and entitlements isolated.
