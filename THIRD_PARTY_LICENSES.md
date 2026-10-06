# Third-party data and licenses

Downlink is licensed under the GPL-3.0 (see `LICENSE`). The following data is bundled with it under
its own license, reproduced here as that license requires.

## Open Podcast Analytics Working Group — podcast-hosts and podcast-prefixes

`src/feeds/podcast-hosts-data.ts` is generated from two lists maintained by the Open Podcast
Analytics Working Group:

- https://github.com/opawg/podcast-hosts (`src/hosts.json`) — podcast hosting providers, by the
  patterns they use in audio URLs
- https://github.com/opawg/podcast-prefixes (`src/prefixes.json`) — podcast analytics "prefix"
  companies, by the patterns they use in audio URLs

Only the patterns and company names are carried; the lists' other fields are not ingested. Both
repositories are published under the MIT License:

```
MIT License

Copyright (c) 2019 Open Podcast Analytics Working Group (podcast-hosts)
Copyright (c) 2020 Open Podcast Analytics Working Group (podcast-prefixes)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
