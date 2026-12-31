# Contributing to Downlink

Thanks for wanting to help. The most useful thing you can send us is a bug report, a feature idea, or a feed that doesn't import properly.

## Bugs, ideas and questions

Post in [Discussions](https://github.com/AwdioMedia/Downlink/discussions) or email [inbox@downlink.io](mailto:inbox@downlink.io). GitHub Issues are limited to maintainers.

You're also welcome to talk about Downlink on [r/ObsidianMD](https://www.reddit.com/r/ObsidianMD/). We read it and post there occasionally, but for bug reports, Discussions or email is the surest way to reach us.

For a bug, please include:

- what you did, what you expected, and what happened instead
- your Downlink version, Obsidian version and operating system
- the feed's URL, if the problem is with one feed

Never post an API key, or a private or subscriber-only feed URL. If the problem involves a private feed, or is a security problem, email us instead of posting it publicly.

## Code

We aren't accepting pull requests at the moment. If you'd like to see something changed, start a Discussion and tell us about it.

Downlink is licensed under [GPL-3.0](LICENSE), so you're free to fork it and make your own version under the same license.

## Building it yourself

You'll need an up-to-date long-term support (LTS) release of [Node.js](https://nodejs.org), version 22 or 24.

```bash
git clone https://github.com/AwdioMedia/Downlink.git
cd Downlink
npm install
npm run build
```

Then copy `main.js`, `manifest.json` and `styles.css` into `.obsidian/plugins/downlink/` in a test vault, and turn Downlink on under **Settings → Community plugins**.

If you change the code, `npm run lint` and `npm test` run the same checks we use.
