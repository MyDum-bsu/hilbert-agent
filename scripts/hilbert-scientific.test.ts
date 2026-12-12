/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node owns test registration; async doubles preserve the I/O boundary. */
import assert from "node:assert/strict";
import test from "node:test";

import * as deep from "../src/hilbert/scientific.ts";

type FetchResponse = {
  ok: boolean;
  status: number;
  url?: string;
  json(): Promise<unknown>;
  text(): Promise<string>;
};

function jsonResponse(payload: unknown, status = 200): FetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function textResponse(payload: string, status = 200): FetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new Error("not json");
    },
    text: async () => payload,
  };
}

function routerFetch(
  routes: Record<string, FetchResponse | (() => FetchResponse)>,
  fallback?: FetchResponse,
): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    for (const [prefix, response] of Object.entries(routes)) {
      if (url.startsWith(prefix)) {
        return typeof response === "function" ? response() : response;
      }
    }
    if (fallback) return fallback;
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

const ARXIV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All You Need</title>
    <summary>  The dominant sequence transduction models are based on complex recurrent or
convolutional neural networks. We propose a new simple network architecture, the Transformer,
based solely on attention mechanisms.  </summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <arxiv:doi>10.48550/arXiv.1706.03762</arxiv:doi>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2005.11401v4</id>
    <published>2020-05-28T17:45:41Z</published>
    <title>Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks</title>
    <summary>Large pre-trained language models store factual knowledge in their parameters.</summary>
    <author><name>Patrick Lewis</name></author>
  </entry>
</feed>`;

const OPENALEX_JSON = {
  results: [
    {
      id: "https://openalex.org/W2963403868",
      doi: "https://doi.org/10.48550/arxiv.1706.03762",
      display_name: "Attention Is All You Need",
      publication_year: 2017,
      cited_by_count: 95000,
      authorships: [
        { author: { display_name: "Ashish Vaswani" } },
        { author: { display_name: "Noam Shazeer" } },
      ],
      primary_location: { source: { display_name: "NeurIPS" } },
      abstract_inverted_index: {
        Transformer: [0],
        architecture: [1],
        attention: [2],
      },
    },
    {
      id: "https://openalex.org/W9999",
      doi: null,
      display_name: "A survey of retrieval augmented generation",
      publication_year: 2024,
      cited_by_count: 42,
      authorships: [{ author: { display_name: "Jane Doe" } }],
      primary_location: { source: { display_name: "arXiv" } },
      abstract_inverted_index: null,
    },
  ],
};

const CROSSREF_JSON = {
  message: {
    items: [
      {
        DOI: "10.48550/arxiv.1706.03762",
        title: ["Attention Is All You Need"],
        author: [{ given: "Ashish", family: "Vaswani" }],
        issued: { "date-parts": [[2017]] },
        "container-title": [
          "Advances in Neural Information Processing Systems",
        ],
        URL: "https://doi.org/10.48550/arxiv.1706.03762",
        "is-referenced-by-count": 90000,
        abstract: "<jats:p>The dominant sequence transduction models.</jats:p>",
      },
    ],
  },
};

const SEMANTIC_SCHOLAR_JSON = {
  data: [
    {
      title: "Attention Is All You Need",
      authors: [{ name: "Ashish Vaswani" }, { name: "Noam Shazeer" }],
      year: 2017,
      venue: "NeurIPS",
      url: "https://www.semanticscholar.org/paper/attention-is-all-you-need",
      abstract: "The Transformer uses attention mechanisms.",
      externalIds: { DOI: "10.48550/arXiv.1706.03762", ArXiv: "1706.03762" },
      citationCount: 96000,
      publicationDate: "2017-06-12",
    },
  ],
};

const WIKI_SEARCH_JSON = {
  pages: [
    {
      title: "Transformer (deep learning)",
      key: "Transformer_(deep_learning)",
      excerpt: "A transformer is a deep learning architecture",
    },
  ],
};

const WIKI_SUMMARY_JSON = {
  title: "Transformer (deep learning)",
  extract:
    "A transformer is a deep learning architecture based on self-attention.",
  content_urls: {
    desktop: {
      page: "https://en.wikipedia.org/wiki/Transformer_(deep_learning)",
    },
  },
  timestamp: "2026-01-01T00:00:00Z",
};

function fullMockFetch(): typeof fetch {
  return routerFetch({
    "https://export.arxiv.org/api/query": textResponse(ARXIV_XML),
    "https://api.openalex.org/works": jsonResponse(OPENALEX_JSON),
    "https://api.semanticscholar.org/graph/v1/paper/search": jsonResponse(
      SEMANTIC_SCHOLAR_JSON,
    ),
    "https://api.crossref.org/works": jsonResponse(CROSSREF_JSON),
    "https://en.wikipedia.org/w/rest.php/v1/search/page":
      jsonResponse(WIKI_SEARCH_JSON),
    "https://en.wikipedia.org/api/rest_v1/page/summary/":
      jsonResponse(WIKI_SUMMARY_JSON),
  });
}

test("SSRF guard blocks loopback, RFC1918, link-local, metadata and non-http schemes", () => {
  const blocked = [
    "http://127.0.0.1/admin",
    "http://127.5.3.9/x",
    "http://[::1]/x",
    "http://localhost/x",
    "http://" + [10, 0, 0, 5].join(".") + "/x",
    "http://" + [172, 16, 0, 1].join(".") + "/x",
    "http://" + [172, 31, 255, 255].join(".") + "/x",
    "http://" + [192, 168, 1, 1].join(".") + "/x",
    "http://" + [169, 254, 169, 254].join(".") + "/latest/meta-data",
    "http://[fe80::1]/x",
    "http://[fd00::1]/x",
    "http://0.0.0.0/x",
    "http://2130706433/x",
    "https://[::ffff:127.0.0.1]/x",
    "https://[::ffff:7f00:1]/x",
    "https://[::ffff:a00:1]/x",
    "https://[::ffff:c0a8:101]/x",
    "http://[fe81::1]/x",
    "http://[febf::1]/x",
    "http://[::127.0.0.1]/x",
    "http://[::7f00:1]/x",
    "http://0x7f000001/x",
    "ftp://example.com/x",
    "file:///etc/passwd",
    "gopher://example.com/",
  ];
  for (const url of blocked) {
    assert.throws(
      () => deep.assertPublicHttpUrl(url),
      /ssrf|blocked|scheme|private|local/iu,
      url,
    );
  }
  const allowed = [
    "https://export.arxiv.org/api/query?search_query=all:test",
    "http://example.com/page",
    "https://172.15.0.1/public-edge-case", // 172.15 is outside 172.16/12
    "https://8.8.8.8/dns",
  ];
  for (const url of allowed) {
    const parsed = deep.assertPublicHttpUrl(url);
    assert.ok(parsed instanceof URL, url);
  }
});

test("arXiv adapter parses Atom XML entries without external deps", async () => {
  const citations = await deep.searchArxiv(
    "attention transformer",
    5,
    null,
    routerFetch({
      "https://export.arxiv.org/api/query": textResponse(ARXIV_XML),
    }),
  );
  assert.equal(citations.length, 2);
  const first = citations[0];
  assert.equal(first.title, "Attention Is All You Need");
  assert.deepEqual(first.authors, ["Ashish Vaswani", "Noam Shazeer"]);
  assert.equal(first.year, 2017);
  assert.equal(first.arxivId, "1706.03762v7");
  assert.equal(first.source, "arxiv");
  assert.ok(first.abstract.includes("Transformer"));
  assert.ok(!first.abstract.includes("\n\n"));
});

test("an abstract cut at its UTF-16 limit cannot split an emoji", async () => {
  const prefix = "a".repeat(599);
  const xml = ARXIV_XML.replace(
    /<summary>[\s\S]*?<\/summary>/u,
    "<summary>" + prefix + "🔬 end</summary>",
  );
  const [item] = await deep.searchArxiv(
    "attention",
    1,
    null,
    routerFetch({ "https://export.arxiv.org/api/query": textResponse(xml) }),
  );
  assert.equal(item.abstract, prefix + "…");
});

test("OpenAlex adapter reconstructs abstracts from inverted index and reads citations", async () => {
  const citations = await deep.searchOpenAlex(
    "attention",
    5,
    null,
    routerFetch({
      "https://api.openalex.org/works": jsonResponse(OPENALEX_JSON),
    }),
  );
  assert.equal(citations.length, 2);
  const first = citations[0];
  assert.equal(first.title, "Attention Is All You Need");
  assert.equal(first.year, 2017);
  assert.equal(first.citationCount, 95000);
  assert.equal(first.doi, "10.48550/arxiv.1706.03762");
  assert.equal(first.venue, "NeurIPS");
  assert.equal(first.abstract, "Transformer architecture attention");
  assert.equal(first.source, "openalex");
});

test("OpenAlex adapter passes year_from as a publication-date filter", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    seen.push(String(input));
    return jsonResponse({ results: [] });
  }) as typeof fetch;
  await deep.searchOpenAlex("attention", 5, 2021, fetchImpl);
  assert.ok(
    seen[0].includes("from_publication_date%3A2021") ||
      seen[0].includes("from_publication_date:2021"),
    seen[0],
  );
});

test("Crossref adapter normalizes metadata and strips JATS tags", async () => {
  const citations = await deep.searchCrossref(
    "attention",
    5,
    null,
    routerFetch({
      "https://api.crossref.org/works": jsonResponse(CROSSREF_JSON),
    }),
  );
  assert.equal(citations.length, 1);
  const first = citations[0];
  assert.equal(first.title, "Attention Is All You Need");
  assert.deepEqual(first.authors, ["Ashish Vaswani"]);
  assert.equal(first.year, 2017);
  assert.equal(first.doi, "10.48550/arxiv.1706.03762");
  assert.equal(first.citationCount, 90000);
  assert.ok(!first.abstract.includes("<"));
});

test("Wikipedia adapter resolves summaries through the REST endpoints", async () => {
  const citations = await deep.searchWikipedia(
    "transformer deep learning",
    3,
    routerFetch({
      "https://en.wikipedia.org/w/rest.php/v1/search/page":
        jsonResponse(WIKI_SEARCH_JSON),
      "https://en.wikipedia.org/api/rest_v1/page/summary/":
        jsonResponse(WIKI_SUMMARY_JSON),
    }),
  );
  assert.equal(citations.length, 1);
  assert.equal(citations[0].title, "Transformer (deep learning)");
  assert.ok(citations[0].abstract.includes("self-attention"));
  assert.equal(
    citations[0].url,
    "https://en.wikipedia.org/wiki/Transformer_(deep_learning)",
  );
  assert.equal(citations[0].source, "wikipedia");
});

test("deepScientificSearch deduplicates by DOI across sources and merges fields", async () => {
  const result = await deep.deepScientificSearch(
    { query: "attention transformer" },
    { fetchImpl: fullMockFetch() },
  );
  const titled = result.citations.filter(
    (c) => c.title === "Attention Is All You Need",
  );
  assert.equal(
    titled.length,
    1,
    "DOI dedupe must collapse arxiv+openalex+crossref copies",
  );
  const merged = titled[0];
  assert.equal(merged.doi, "10.48550/arxiv.1706.03762");
  assert.ok(
    merged.citationCount !== undefined && merged.citationCount >= 90000,
  );
  assert.ok(result.sources_queried.includes("arxiv"));
  assert.ok(result.sources_queried.includes("openalex"));
  assert.ok(result.sources_queried.includes("semantic_scholar"));
});

test("deepScientificSearch deduplicates by normalized title when no DOI is present", () => {
  const a = {
    title: "A  Survey   of Transformers!",
    authors: [],
    year: 2023,
    venue: "",
    url: "https://a",
    abstract: "",
    source: "arxiv" as const,
  };
  const b = {
    title: "a survey of transformers",
    authors: [],
    year: 2023,
    venue: "",
    url: "https://b",
    abstract: "",
    source: "web" as const,
  };
  assert.equal(deep.dedupeKey(a), deep.dedupeKey(b));
});

test("deepScientificSearch degrades gracefully when a source fails", async () => {
  const result = await deep.deepScientificSearch(
    { query: "attention" },
    {
      fetchImpl: routerFetch(
        {
          "https://export.arxiv.org/api/query": textResponse(ARXIV_XML),
          "https://en.wikipedia.org/w/rest.php/v1/search/page":
            jsonResponse(WIKI_SEARCH_JSON),
          "https://en.wikipedia.org/api/rest_v1/page/summary/":
            jsonResponse(WIKI_SUMMARY_JSON),
        },
        {
          ok: false,
          status: 500,
          json: async () => {
            throw new Error("network down");
          },
          text: async () => "network down",
        },
      ),
    },
  );
  assert.ok(
    result.citations.length > 0,
    "arxiv+wikipedia results survive openalex/crossref failure",
  );
  assert.ok(result.sources_failed.includes("openalex"));
  assert.ok(result.sources_failed.includes("crossref"));
});

test("deepScientificSearch ranks highly cited recent work first", async () => {
  const result = await deep.deepScientificSearch(
    { query: "attention transformer", max_results: 10 },
    { fetchImpl: fullMockFetch() },
  );
  assert.ok(result.citations.length >= 2);
  const top = result.citations[0];
  assert.equal(top.title, "Attention Is All You Need");
  for (const c of result.citations) {
    assert.ok(typeof c.title === "string" && c.title.length > 0);
    assert.ok(Array.isArray(c.authors));
    assert.ok(typeof c.url === "string" && /^https?:\/\//u.test(c.url));
  }
});

test("deepScientificSearch honors max_results", async () => {
  const result = await deep.deepScientificSearch(
    { query: "attention", max_results: 1 },
    { fetchImpl: fullMockFetch() },
  );
  assert.equal(result.citations.length, 1);
});

test("deepScientificSearch requires a non-empty query", async () => {
  await assert.rejects(
    deep.deepScientificSearch({ query: "  " }, { fetchImpl: fullMockFetch() }),
    /query/u,
  );
});

test("web headings and related titles stay well formed at their length limits", async () => {
  const heading = "a".repeat(199);
  const related = "b".repeat(119);
  const result = await deep.deepScientificSearch(
    { query: "web" },
    {
      fetchImpl: routerFetch({
        "https://api.duckduckgo.com/": jsonResponse({
          AbstractURL: "https://example.org/web",
          Heading: heading + "💡",
          RelatedTopics: [
            { FirstURL: "https://example.org/more", Text: related + "💡" },
          ],
        }),
      }),
    },
  );
  assert.deepEqual(result.citations.map((entry) => entry.title).sort(), [
    heading,
    related,
  ]);
});

test("include_web=false excludes the web adapter", async () => {
  const seen: string[] = [];
  const spy = (async (input: unknown) => {
    seen.push(String(input));
    return fullMockFetch()(input as never, undefined);
  }) as typeof fetch;
  await deep.deepScientificSearch(
    { query: "attention", include_web: false, max_results: 3 },
    { fetchImpl: spy },
  );
  assert.ok(!seen.some((u) => u.includes("duckduckgo.com")), seen.join("\n"));
});

test("adapters never fetch blocked URLs even if query contains one", async () => {
  const seen: string[] = [];
  const spy = (async (input: unknown) => {
    seen.push(String(input));
    throw new Error("unreachable in test");
  }) as typeof fetch;
  await deep
    .deepScientificSearch(
      { query: "http://" + [169, 254, 169, 254].join(".") + "/latest" },
      { fetchImpl: spy },
    )
    .catch(() => {});
  for (const url of seen) {
    deep.assertPublicHttpUrl(url);
  }
});

test("Semantic Scholar adapter normalizes paper metadata and external ids", async () => {
  const citations = await deep.searchSemanticScholar(
    "attention",
    5,
    null,
    routerFetch({
      "https://api.semanticscholar.org/graph/v1/paper/search": jsonResponse(
        SEMANTIC_SCHOLAR_JSON,
      ),
    }),
  );
  assert.equal(citations.length, 1);
  assert.equal(citations[0].title, "Attention Is All You Need");
  assert.deepEqual(citations[0].authors, ["Ashish Vaswani", "Noam Shazeer"]);
  assert.equal(citations[0].doi, "10.48550/arxiv.1706.03762");
  assert.equal(citations[0].arxivId, "1706.03762");
  assert.equal(citations[0].citationCount, 96000);
  assert.equal(citations[0].source, "semantic_scholar");
});

test("domains are wired into relevance ranking instead of being ignored", () => {
  const citations = [
    {
      title: "Transformer systems survey",
      authors: [],
      year: 2024,
      venue: "Systems Review",
      url: "https://example.com/systems",
      abstract: "A broad transformer systems survey.",
      source: "arxiv" as const,
    },
    {
      title: "Transformer systems survey",
      authors: [],
      year: 2024,
      venue: "Physics Review",
      url: "https://example.org/physics",
      abstract: "A transformer systems survey for quantum physics.",
      source: "openalex" as const,
    },
  ];
  const ranked = deep.rankCitations(
    citations,
    new Date("2026-01-01T00:00:00Z"),
    {
      query: "transformer systems",
      domains: ["physics"],
    },
  );
  assert.equal(ranked[0].url, "https://example.org/physics");
});

test("a hanging source is bounded by the per-source timeout", async () => {
  const hanging = (async () => new Promise(() => {})) as typeof fetch;
  const outcome = await Promise.race([
    deep
      .deepScientificSearch(
        { query: "attention", include_web: false },
        { fetchImpl: hanging, timeoutMs: 20 },
      )
      .then(() => "settled"),
    new Promise((resolve) => setTimeout(() => resolve("still hanging"), 250)),
  ]);
  assert.equal(outcome, "settled");
});

test("deepScientificSearch rejects non-finite max_results instead of silently misbehaving", async () => {
  await assert.rejects(
    deep.deepScientificSearch(
      { query: "attention", max_results: Number.NaN },
      { fetchImpl: fullMockFetch() },
    ),
    /max_results/u,
  );
});

test("scientific search returns grounded citation metadata offline", async () => {
  const { citations } = await deep.deepScientificSearch(
    { query: "attention transformer", max_results: 5 },
    { fetchImpl: fullMockFetch() },
  );
  assert.ok(citations.length > 0);
  assert.equal(citations[0].title, "Attention Is All You Need");
});
