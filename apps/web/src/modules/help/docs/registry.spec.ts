import { describe, expect, it } from 'vitest'
import { articles, searchArticles } from './registry'

/**
 * `searchArticles` (#1605) over the bundled documentation: the index is built
 * once at module load, so these cases pin the behaviour a reader sees — an
 * exact word ranks the article that is about it, a one-letter typo still finds
 * it, a term deep in a body carries its section link and excerpt, and an empty
 * field is the rail's own list rather than every article.
 */

const slugs = (query: string) => searchArticles(query).map((match) => match.article.slug)

describe('searchArticles', () => {
  it('answers [] for an empty or whitespace-only query, never every article', () => {
    expect(searchArticles('')).toEqual([])
    expect(searchArticles('   ')).toEqual([])
  })

  it('ranks the article whose title is the word first', () => {
    expect(slugs('Quickstart')[0]).toBe('quickstart')
  })

  it('finds a title with one letter dropped', () => {
    expect(slugs('Quikstart')).toContain('quickstart')
  })

  it('folds case', () => {
    expect(slugs('QUICKSTART')).toContain('quickstart')
  })

  it('finds a body term through the prose, not the heading, and reports its section and excerpt', () => {
    // `enqueues` sits in the prose under "The outbox"; the heading itself does
    // not spell it, so the section link can only come from the body scan.
    const ingestion = searchArticles('enqueues').find((match) => match.article.slug === 'ingestion')
    expect(ingestion).toBeDefined()
    expect(ingestion!.count).toBeGreaterThan(0)
    expect(ingestion!.headings.map((heading) => heading.text)).toContain('The outbox')
    expect(ingestion!.headings.some((heading) => heading.text.toLowerCase().includes('enqueues'))).toBe(false)
    expect(ingestion!.excerpt).toContain('enqueues')
  })

  it('finds an article by a heading that its title does not carry', () => {
    const ingestion = searchArticles('Idempotence').find((match) => match.article.slug === 'ingestion')
    expect(ingestion).toBeDefined()
    expect(ingestion!.headings).toContainEqual({ text: 'Idempotence', id: 'idempotence', level: 2 })
  })

  it('answers no hits for a word the documentation never uses', () => {
    expect(searchArticles('zzzzqqq')).toEqual([])
  })

  it('only ever returns articles from the bundled set, once each', () => {
    const hits = searchArticles('the')
    const unique = new Set(hits.map((match) => match.article.slug))
    expect(unique.size).toBe(hits.length)
    for (const match of hits) expect(articles).toContain(match.article)
  })
})
