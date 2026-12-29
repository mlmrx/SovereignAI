'use strict';
/* The showcase scripts: one entry per use case, each a short sequence of
   scenes that showcase.js animates and scripts/build-showcase.js writes out
   in words on /showcase.

   Where a line is quoted here it is what the product printed. The terminal
   output and the model answers were captured by running SovereignAI on a
   laptop (32 GB of memory, a 4 GB graphics card, llama3.1 at 8B) against the
   files of an invented resident. Host names, addresses and tokens are
   replaced with examples. Nothing in a scene is roadmap: test/showcase.test.js
   checks every command against the real command line.

   Step kinds: cmd (typed command), out (a printed line), you / ai (chat),
   row, kv, head, note, big (a figure), bar (a fit bar), quote, chips, hub,
   btns, strike (erases the row whose id it names). */
(function (root) {
  root.SHOWCASE_CASES = [
    {
      id: 'ask-your-documents',
      tag: 'Knowledge',
      title: 'Ask your own documents',
      hook: 'Drop in a lease. Get the clause, quoted, with the file it came from.',
      ships: ['the Knowledge view', '`GET /api/search`', 'the same ranking feeds chat and the MCP tools'],
      limit: 'It finds and quotes. A small model can still misread a clause, which is why the passage and the file name are shown: check them.',
      tryIt: 'Open Knowledge, drop in a file, ask.',
      scenes: [
        {
          say: 'Drop in the papers you actually have to deal with: a lease, an insurance schedule, last August’s meeting notes.',
          win: 'app', nav: 'Knowledge',
          items: [
            { k: 'head', t: 'Your documents' },
            { k: 'row', t: 'studio-lease-2026.md', tag: 'indexed · embedded' },
            { k: 'row', t: 'ops-meeting-2026-08-12.md', tag: 'indexed · embedded' },
            { k: 'row', t: 'insurance-policy-shield.md', tag: 'indexed · embedded' },
            { k: 'note', t: 'Text is extracted and indexed on this machine: PDF, DOCX, Markdown, plain text.' },
          ],
        },
        {
          say: 'Ask in your own words. The passage that answers comes first, with your words marked in it.',
          win: 'app', nav: 'Knowledge',
          items: [
            { k: 'you', t: 'when does the lease renew and how much notice' },
            { k: 'quote', src: 'studio-lease-2026.md · covers lease, renew, notice', t: 'Clause 14. Renewal. This agreement {{renews}} automatically for a further twelve months on 1 March of each year unless either party gives sixty (60) days written {{notice}} of non-{{renewal}} before the {{renewal}} date.' },
            { k: 'row', t: 'ops-meeting-2026-08-12.md', tag: 'also covers lease, renew, notice' },
            { k: 'row', t: 'insurance-policy-shield.md', tag: 'covers renew' },
          ],
        },
        {
          say: 'In chat, the answer cites the passage it used. This reply is the real one, from an 8-billion-parameter model on a laptop.',
          win: 'app', nav: 'Chat',
          items: [
            { k: 'you', t: 'What does my studio lease say about renewal? Quote the clause and name the file.' },
            { k: 'ai', t: 'According to [1] (studio-lease-2026.md), Clause 14 states: "This agreement renews automatically for a further twelve months on 1 March of each year unless either party gives sixty (60) days written notice of non-renewal before the renewal date."', cites: ['[1] studio-lease-2026.md'], meta: 'ollama / llama3.1 · weights 46e0c10c039e · answered on this machine' },
          ],
        },
        {
          say: 'And when your documents do not say, it says so.',
          win: 'app', nav: 'Chat',
          items: [
            { k: 'you', t: 'What does my lease say about subletting?' },
            { k: 'ai', t: 'There is no information about subletting in the provided excerpts.', meta: 'ollama / llama3.1 · answered on this machine' },
            { k: 'note', t: 'Keyword search always works, offline. A local embedding model adds meaning-based search when you install one.' },
          ],
        },
      ],
    },
    {
      id: 'subscriptions-in-your-inbox',
      tag: 'Life import',
      title: 'Find the subscriptions hiding in your inbox',
      hook: 'A mailbox file in, a list of what you pay for out. No password, no connector, no model.',
      ships: ['`sovereign import-email`', 'Mind → Life signals', '`GET /api/life`'],
      limit: 'Pattern matching, not understanding. It reads dates the US way, knows a short list of currencies, and will miss a receipt that is worded unusually. Every record shows the sentence it was read from and can be deleted.',
      tryIt: 'sovereign import-email takeout.mbox --dry-run',
      scenes: [
        {
          say: 'Export your mailbox as a file; Google Takeout will give you one. No password changes hands.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'sovereign import-email takeout.mbox --dry-run' },
            { k: 'out', t: 'Scanning takeout.mbox for life records — pattern matching only, on this machine; email bodies are not stored.' },
            { k: 'out', t: 'Dry run: nothing will be written.' },
            { k: 'out', tone: 'ok', t: 'Scanned 48 messages: 43 receipts, 44 subscriptions, 2 renewals, 1 booking (dry run — not stored).' },
          ],
        },
        {
          say: 'Happy with the preview? Run it for real. Only the sentence that justifies each record is kept.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'sovereign import-email takeout.mbox' },
            { k: 'out', tone: 'ok', t: 'Scanned 48 messages: 43 receipts, 44 subscriptions, 2 renewals, 1 booking.' },
            { k: 'out', t: 'Review them in the Mind view: subscription audit and renewals radar are live. Heuristics can be wrong — every record shows its evidence.' },
          ],
        },
        {
          say: 'A year of receipts adds up to a number nobody else is going to show you.',
          win: 'app', nav: 'Mind',
          items: [
            { k: 'head', t: 'Subscription audit' },
            { k: 'big', t: '$136.97', label: 'a month, estimated, across 4 recurring merchants' },
            { k: 'row', t: 'Brushwork', tag: '$59.99 · monthly · seen 12 times' },
            { k: 'row', t: 'IronWorks Gym', tag: '$49.00 · monthly · seen 13 times' },
            { k: 'row', t: 'Streamly', tag: '$17.99 · monthly · seen 12 times' },
            { k: 'row', t: 'Skyvault', tag: '$9.99 · monthly · last seen 160 days ago', hit: true },
          ],
        },
        {
          say: 'And the two charges about to land, each with the sentence it was read from.',
          win: 'app', nav: 'Mind',
          items: [
            { k: 'head', t: 'Renewals radar' },
            { k: 'row', t: 'Shield Insurance', tag: 'in 20 days · $1,240.00' },
            { k: 'row', t: 'IronWorks Gym', tag: 'in 28 days · $588.00', hit: true },
            { k: 'quote', src: 'the evidence kept for that record', t: 'Your annual membership {{renews on January 26, 2027}} for {{$588.00}} unless you cancel before the renewal date.' },
          ],
        },
      ],
    },
    {
      id: 'leave-with-everything',
      tag: 'Exit',
      title: 'Leave with everything, and prove it',
      hook: 'One file holds the whole workspace. Anyone can check it against its own checksums.',
      ships: ['`sovereign export`', '`sovereign verify`', '`sovereign import`', 'a documented archive format'],
      limit: 'The archive is plain JSON unless you pass --encrypt. Lose the passphrase and the encrypted archive is gone: there is no recovery, by design.',
      tryIt: 'sovereign export me.json && sovereign verify me.json',
      scenes: [
        {
          say: 'The test of ownership is whether you can leave. One command writes everything out.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'sovereign export atlas.json' },
            { k: 'out', tone: 'ok', t: 'Exported 150 rows to atlas.json' },
            { k: 'out', t: 'Archive digest sha256:21a0be0e5e1d3c6905f080129e1da880a164bebd36f1f485cd47f5c8c14817f7' },
            { k: 'out', t: 'Verify anytime with: sovereign verify atlas.json' },
          ],
        },
        {
          say: 'Anyone can check the archive against its own manifest, without importing a thing.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'sovereign verify atlas.json' },
            { k: 'out', t: '  ✓ conversations: 7 rows' },
            { k: 'out', t: '  ✓ messages: 18 rows' },
            { k: 'out', t: '  ✓ memories: 26 rows' },
            { k: 'out', t: '  ✓ life_records: 90 rows' },
            { k: 'out', t: '  ✓ documents: 3 rows' },
            { k: 'out', tone: 'ok', t: 'Result: verified. Archive digest sha256:21a0be0e5e1d…' },
          ],
        },
        {
          say: 'Change one remembered fact inside the file, and the check names the table that was touched.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'sovereign verify tampered.json' },
            { k: 'out', t: '  ✓ messages: 18 rows' },
            { k: 'out', tone: 'bad', t: '  ✗ memories: 26 rows — expected 26 rows / bf8c54ea0581, found 26 rows / 2a2f51220e4b' },
            { k: 'out', t: '  ✓ life_records: 90 rows' },
            { k: 'out', tone: 'bad', t: 'Result: FAILED verification.' },
          ],
        },
        {
          say: 'Taking it somewhere you do not control? Seal it with a passphrase only you hold.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'sovereign export atlas.enc.json --encrypt' },
            { k: 'out', tone: 'ok', t: 'Exported 150 rows to atlas.enc.json (encrypted: aes-256-gcm, scrypt-derived key)' },
            { k: 'out', t: 'Verify anytime with: sovereign verify atlas.enc.json' },
          ],
        },
      ],
    },
    {
      id: 'a-model-that-fits',
      tag: 'Models',
      title: 'Pick a model that fits your machine',
      hook: 'The shelf is sized against your memory from each model’s real download, with the licence shown first.',
      ships: ['the starter shelf', '`GET /api/model-shelf`', '`sovereign doctor`'],
      limit: 'The fit is arithmetic on download size and installed memory, not a benchmark. It tells you a model will load, not that it will be quick.',
      tryIt: 'sovereign doctor',
      scenes: [
        {
          say: 'Before you download twenty gigabytes, ask what this machine can carry. This one has 32 GB of memory and a 4 GB graphics card.',
          win: 'app', nav: 'Models',
          items: [
            { k: 'head', t: 'Everyday chat' },
            { k: 'bar', t: 'gemma4:e4b', pct: 34, fit: 'fits', note: 'fits · 6.6 GB' },
            { k: 'bar', t: 'granite4.2:3b', pct: 12, fit: 'fits', note: 'fits · 2.2 GB' },
            { k: 'head', t: 'Reasoning' },
            { k: 'bar', t: 'qwen3.8:27b', pct: 94, fit: 'tight', note: 'tight · 18 GB' },
            { k: 'bar', t: 'muse-glimmer-1.5:30b', pct: 99, fit: 'tight', note: 'tight · 19 GB' },
            { k: 'head', t: 'Frontier class' },
            { k: 'bar', t: 'qwen4:35b-a3b', pct: 100, fit: 'too-big', note: 'too big · 37 GB' },
          ],
        },
        {
          say: 'Every entry shows its licence before you pull it. A model you may not use for work is not yours in the way you think.',
          win: 'app', nav: 'Models',
          items: [
            { k: 'row', t: 'gemma4:e4b', tag: 'Apache-2.0' },
            { k: 'row', t: 'nemotron-3.5-lightning:30b', tag: 'OpenMDW-1.1 · commercial use allowed' },
            { k: 'row', t: 'lfm3:1.7b', tag: 'LFM Open License v1.0 · commercial use under US$10M revenue', hit: true },
          ],
        },
        {
          say: 'Pick one for each job. A small model can write your memory while a bigger one does the talking.',
          win: 'app', nav: 'Models',
          items: [
            { k: 'kv', key: 'Chat', t: 'gemma4:e4b' },
            { k: 'kv', key: 'Memory-writing', t: 'qwen3.5:2b' },
            { k: 'kv', key: 'Embeddings', t: 'embeddinggemma-2:270m' },
            { k: 'btns', list: ['Apply'], press: 0 },
            { k: 'note', t: 'Sizes are the 4-bit download. Context length and your other programs take memory too.' },
          ],
        },
      ],
    },
    {
      id: 'a-model-with-your-voice',
      tag: 'Models',
      title: 'Bake a model that talks the way you want',
      hook: 'A base model, a system prompt and a few parameters, saved as a recipe you can rebuild anywhere.',
      ships: ['Model Studio', '`POST /api/model-recipes`', 'recipes travel in every export'],
      limit: 'A recipe shapes how a model behaves. It does not teach it anything new: training on your own conversations is a separate, experimental feature.',
      tryIt: 'Open Models → Model Studio → New recipe.',
      scenes: [
        {
          say: 'A model’s manner is configuration. Write it down once, as a recipe.',
          win: 'app', nav: 'Models',
          items: [
            { k: 'head', t: 'New recipe' },
            { k: 'kv', key: 'Name', t: 'atlas-terse' },
            { k: 'kv', key: 'Base', t: 'gemma3:1b' },
            { k: 'kv', key: 'System prompt', t: 'Answer in one short sentence. No preamble.' },
            { k: 'kv', key: 'temperature', t: '0.2' },
            { k: 'btns', list: ['Save', 'Build'], press: 1 },
          ],
        },
        {
          say: 'Build it. Ollama wraps the recipe around weights you already have: nothing is trained, nothing is downloaded. Here it took three seconds.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'ollama list' },
            { k: 'out', tone: 'ok', t: 'atlas-terse:latest      2399a9c5ff18    815 MB' },
            { k: 'out', t: 'gemma3:1b               8648f39daa8f    815 MB' },
            { k: 'out', t: 'llama3.1:latest         46e0c10c039e    4.9 GB' },
          ],
        },
        {
          say: 'Ask it anything. It answers the way you told it to, in every tool that talks to your Ollama.',
          win: 'app', nav: 'Chat',
          items: [
            { k: 'you', t: 'Why is the sky blue?' },
            { k: 'ai', t: 'Sunlight is made of all colors, and blue light is scattered more by the atmosphere than other colors.', meta: 'ollama / atlas-terse · weights 2399a9c5ff18 · answered on this machine' },
          ],
        },
        {
          say: 'The recipe is part of your workspace. It leaves in the same export, so the model can be rebuilt on the next machine.',
          win: 'term',
          items: [
            { k: 'cmd', t: 'sovereign verify atlas.json' },
            { k: 'out', t: '  ✓ memories: 26 rows' },
            { k: 'out', tone: 'ok', t: '  ✓ model_recipes: 1 rows' },
            { k: 'out', tone: 'ok', t: 'Result: verified.' },
          ],
        },
      ],
    },
  ];
})(typeof window !== 'undefined' ? window : globalThis);
