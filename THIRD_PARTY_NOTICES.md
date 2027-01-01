# Third-party notices

Parts of this project are adapted from **dsh-tool-search** by Letter2025
(https://github.com/Letter2025/dsh-tool-search), used under the MIT License:

- `lib/groups.js`, `lib/catalog.js`, `lib/matcher.js`, `lib/disclosure.js`
  and `lib/config.js` are adapted from the corresponding `dsh-tool-search`
  modules (`lib/groups.js`, `lib/catalog.js`, `lib/matcher.js`,
  `lib/disclosure.js`, `lib/config.js`).
- The bridge tool interaction shape (`tool_search` / `tool_describe` /
  `tool_call`) and the keyword/rerank ranking rules follow that project's
  design.
- `lib/engine.js`, `lib/registry.js` and `lib/index.js` implement a different
  root-level disclosure mechanism and nested-dispatch bridge.

Upstream MIT license text:

```
MIT License

Copyright (c) 2026 Letter2025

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
