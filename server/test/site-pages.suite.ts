/**
 * The homepage and what the whole pages site needs to be found, shared and followed (spec
 * server-deployment "The site can be found and shared"; beta-waitlist "The beta pages give the open
 * ways in"). Every check reads what `buildSite` wrote from a copy of this checkout's `deploy/site/`.
 * The form contract is `beta-site.suite.ts`; the routes and headers are `deploy-config.suite.ts`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, eq, section } from './harness';
import { filesUnder, startTags } from './beta-site.suite';
import { buildSite, DEPLOY_VALUE_PAGES, ROOT_FILES, type BuildSiteResult } from '../src/site/build';
import { LEGAL_PAGES, pageText } from '../src/site/legal-pages';
import { COLORS, SCHEMES, type ColorRole } from '../../src/design/tokens';

const ROOT = process.cwd();
const SITE_DIR = path.join(ROOT, 'deploy', 'site');
const ENV: Record<string, string> = {
  WHIM_SUPPORT_EMAIL: 'support@pages.example.test',
  WHIM_BETA_SIGNUP_URL: 'https://api.pages.example.test/beta/signup',
};

/** The value of `KEY=` / `KEY =` in a committed config file. */
function configValue(rel: string, key: string): string {
  const line = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').find((entry) => entry.split('=')[0].trim() === key);
  if (line === undefined) throw new Error(`fixture: ${rel} sets no ${key}`);
  return line.slice(line.indexOf('=') + 1).trim();
}

const WEB_ORIGIN = `https://${configValue('deploy/defaults.env', 'WHIM_WEB_HOST')}`;
const TESTFLIGHT = /https:\/\/testflight\.apple\.com\/join\/\w+/;
const TESTERS_GROUP = 'https://groups.google.com/g/whim-beta-testers';
const PLAY_TEST = `https://play.google.com/apps/testing/${configValue('release/whim-release.xcconfig', 'WHIM_APP_ID')}`;

/** Pages meant to be found, by address. The other deploy-value pages are asked for by name and must
 *  stay out of search; the version-1 policy is a dated record and keeps the page it was published as. */
const FOUND: Readonly<Record<string, string>> = { '/': 'index.html', '/beta': 'beta.html', '/support': 'support.html' };
const SHARED = ['index.html', 'beta.html'];
const FROZEN = 'privacy-v1.html';
const HOMEPAGE_BUDGET_BYTES = 600_000;

type Site = ReadonlyMap<string, Buffer>;

function text(site: Site, file: string): string {
  return site.get(file)?.toString('utf8') ?? '';
}

function edited(site: Site, file: string, from: string, to: string): Site {
  const html = text(site, file);
  if (!html.includes(from)) throw new Error(`fixture: ${file} no longer contains ${JSON.stringify(from)}`);
  return new Map([...site, [file, Buffer.from(html.replace(from, to))]]);
}

/** Every `content` of the page's `<meta name|property="key">`. */
function metas(html: string, key: string): string[] {
  return startTags(html)
    .filter((tag) => tag.name === 'meta' && (tag.attrs.get('name') === key || tag.attrs.get('property') === key))
    .map((tag) => tag.attrs.get('content') ?? '');
}

/** A PNG's width and height, from its IHDR chunk. */
function pngSize(bytes: Buffer): string {
  return bytes.subarray(1, 4).toString('latin1') === 'PNG' ? `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}` : 'not a PNG';
}

function shareProblems(site: Site, file: string, address: string): string[] {
  const html = text(site, file);
  const one = (key: string): string => metas(html, key).join('|');
  const problems = ['og:title', 'og:description', 'og:site_name', 'og:image:alt'].filter((key) => one(key) === '').map((key) => `${file} has no ${key}`);
  if (one('og:url') !== address) problems.push(`${file}: og:url is ${one('og:url')}, not ${address}`);
  if (one('twitter:card') !== 'summary_large_image') problems.push(`${file} has no large card`);
  const image = one('og:image');
  const bytes = image.startsWith(`${WEB_ORIGIN}/`) ? site.get(image.slice(WEB_ORIGIN.length + 1)) : undefined;
  const size = bytes === undefined ? 'not published' : pngSize(bytes);
  if (size !== '1200x630' || size !== `${one('og:image:width')}x${one('og:image:height')}`) problems.push(`${file}: the share image ${image} is ${size}, not the 1200x630 it names`);
  return problems;
}

/** Title, description, canonical address and share tags of the pages to be found; `noindex` on the rest. */
function findabilityProblems(site: Site): string[] {
  const problems: string[] = [];
  for (const [route, file] of Object.entries(FOUND)) {
    const html = text(site, file);
    const address = `${WEB_ORIGIN}${route}`;
    const canonical = startTags(html).filter((tag) => tag.name === 'link' && tag.attrs.get('rel') === 'canonical').map((tag) => tag.attrs.get('href'));
    if (canonical.join('|') !== address) problems.push(`${file}: canonical is ${canonical.join('|') || 'missing'}, not ${address}`);
    const [description = ''] = metas(html, 'description');
    if (description.length < 50 || description.length > 200) problems.push(`${file}: the description is ${description.length} characters`);
    if (metas(html, 'robots').length > 0) problems.push(`${file} tells crawlers to stay away`);
    if (SHARED.includes(file)) problems.push(...shareProblems(site, file, address));
  }
  for (const file of DEPLOY_VALUE_PAGES) {
    const html = text(site, file);
    if (html.split('<title>').length !== 2 || html.includes('<title></title>')) problems.push(`${file} needs exactly one title`);
    if (file !== FROZEN && !Object.values(FOUND).includes(file) && metas(html, 'robots').join('|') !== 'noindex') problems.push(`${file} is not marked noindex`);
  }
  return problems;
}

/** robots.txt keeps nobody out and names the sitemap; the sitemap lists the found and legal pages. */
function crawlFileProblems(site: Site): string[] {
  const problems: string[] = [];
  const robots = text(site, 'robots.txt').split('\n').map((line) => line.trim());
  if (!robots.includes('User-agent: *') || robots.some((line) => /^disallow:\s*\S/i.test(line))) problems.push('robots.txt keeps a crawler out');
  if (!robots.includes(`Sitemap: ${WEB_ORIGIN}/sitemap.xml`)) problems.push('robots.txt does not name the sitemap');
  const listed = [...text(site, 'sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  const expected = [...Object.keys(FOUND), ...LEGAL_PAGES.map((page) => `/${page.replace('.html', '')}`)].map((route) => `${WEB_ORIGIN}${route}`);
  const missing = expected.filter((address) => !listed.includes(address));
  const extra = listed.filter((address) => !expected.includes(address));
  if (missing.length + extra.length > 0) problems.push(`sitemap.xml misses [${missing.join(', ')}] and wrongly lists [${extra.join(', ')}]`);
  return problems;
}

/** The published file an address on this site answers with, if any. */
function fileFor(site: Site, address: string): string | undefined {
  const rel = address.slice(1);
  return [FOUND[address], rel, `${rel}.html`, `${rel.replaceAll('/', '-')}.html`].find((file) => file !== undefined && file !== '' && site.has(file));
}

function linkProblem(site: Site, file: string, target: string): string | undefined {
  const [address, id] = target.split('#');
  const to = address === '' ? file : fileFor(site, address);
  if (to === undefined) return `${file} links ${target}, which nothing answers`;
  const found = id === undefined || startTags(text(site, to)).some((tag) => tag.attrs.get('id') === id);
  return found ? undefined : `${file} links ${target}, but ${to} has no #${id}`;
}

/** Every link inside the site lands on a page, and on the part of it that it names; every picture and
 *  icon is the site's own (the CSP refuses any other) and carries its size and a text alternative. */
function linkProblems(site: Site): string[] {
  return DEPLOY_VALUE_PAGES.flatMap((file) => startTags(text(site, file)).flatMap((tag) => {
    const problems: Array<string | undefined> = [];
    const target = tag.attrs.get('href') ?? tag.attrs.get('src');
    if (target !== undefined && /^[/#]/.test(target)) problems.push(linkProblem(site, file, target));
    const loads = tag.name === 'img' || tag.name === 'source' || (tag.name === 'link' && tag.attrs.get('rel') !== 'canonical');
    const loaded = tag.attrs.get('srcset') ?? target ?? '';
    if (loads && !/^\/(assets\/|favicon\.ico$)/.test(loaded)) problems.push(`${file} loads ${loaded}, which the CSP refuses`);
    if (tag.attrs.has('srcset') && fileFor(site, loaded) === undefined) problems.push(`${file} loads ${loaded}, which nothing answers`);
    if (tag.name === 'img' && !['alt', 'width', 'height'].every((name) => tag.attrs.has(name))) problems.push(`${file}: ${target} lacks alt, width or height`);
    return problems.filter((problem) => problem !== undefined);
  }));
}

function hrefs(site: Site, file: string): string[] {
  return startTags(text(site, file)).filter((tag) => tag.name === 'a').map((tag) => tag.attrs.get('href') ?? '');
}

/** The open ways in: TestFlight for iPhone; the testers group, then the Play test, for Android. */
function wayInProblems(site: Site, testFlight: string): string[] {
  const problems: string[] = [];
  const home = hrefs(site, 'index.html');
  for (const target of [testFlight, '/beta#android']) if (!home.includes(target)) problems.push(`index.html does not link ${target}`);
  const beta = hrefs(site, 'beta.html');
  if (!beta.includes(testFlight)) problems.push(`beta.html does not link ${testFlight}`);
  if (!beta.includes(TESTERS_GROUP) || beta.indexOf(PLAY_TEST) < beta.indexOf(TESTERS_GROUP)) problems.push('beta.html does not link the testers group and then the Play test');
  if (!pageText(text(site, 'beta.html')).includes('14 days')) problems.push('beta.html does not ask Android testers to stay for 14 days');
  for (const file of ['beta-thanks.html', 'beta-retry.html']) {
    if (!hrefs(site, file).includes('/beta#android')) problems.push(`${file} does not link the Android steps`);
  }
  return problems;
}

/** Things the beta no longer does, and claims about Whim that are not true. */
const UNTRUE = [
  /tester invites?|google play invite/i,
  /invite you when|email your beta invitation|email you the testflight/i,
  /everything stays on your phone/i,
  /on-device ai/i,
  /no analytics/i,
  /free forever/i,
  /reach the internet/i,
] as const;

function untrueClaims(site: Site): string[] {
  return DEPLOY_VALUE_PAGES.filter((file) => file !== FROZEN).flatMap((file) => {
    const html = text(site, file);
    const words = [pageText(html), ...metas(html, 'description'), ...metas(html, 'og:description')].join('\n');
    return UNTRUE.flatMap((claim) => { const found = claim.exec(words); return found ? [`${file} says ${JSON.stringify(found[0])}`] : []; });
  });
}

/** What a first visit to `/` can download: the page and every picture it names. */
function homepageBytes(site: Site): number {
  const html = text(site, 'index.html');
  const pictures = new Set([...html.matchAll(/(?:src|srcset)="\/([^"]+)"/g)].map((match) => match[1]));
  return [...pictures].reduce((sum, file) => sum + (site.get(file)?.length ?? 0), Buffer.byteLength(html));
}

/** The shared styles' colour variables that differ from the design tokens. Light comes first. */
function colourProblems(css: string): string[] {
  const blocks = css.split(':root {').slice(1).filter((block) => block.includes('--bg:'));
  return SCHEMES.flatMap((scheme, index) => {
    const declared = (blocks[index] ?? '').split('}')[0].split(';')
      .map((entry) => entry.split(':').map((part) => part.trim()))
      .filter(([name, value = '']) => name.startsWith('--') && value.startsWith('#'));
    if (declared.length === 0) return [`base.css declares no ${scheme} colours`];
    return declared
      .map(([name, value]) => [name, value, COLORS[scheme][name.slice(2) as ColorRole] ?? 'undefined'])
      .filter(([, value, token]) => value !== token)
      .map(([name, value, token]) => `base.css: ${scheme} ${name} is ${value}, the token is ${token}`);
  });
}

async function build(edit?: (siteDir: string) => void): Promise<{ readonly result: BuildSiteResult; readonly site: Site }> {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-site-pages-repo-'));
  try {
    const siteDir = path.join(repoRoot, 'deploy', 'site');
    fs.cpSync(SITE_DIR, siteDir, { recursive: true });
    edit?.(siteDir);
    const outDir = path.join(repoRoot, 'out');
    const result = await buildSite({ repoRoot, env: ENV, outDir, runAssociationFiles: async () => { throw new Error('no fingerprints are committed in the fixture repo'); } });
    const files = result.ok ? filesUnder(outDir) : [];
    return { result, site: new Map(files.map((file) => [file, fs.readFileSync(path.join(outDir, file))])) };
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
}

function caught(name: string, problems: readonly string[], needle: string): void {
  check(`  red: ${name}`, problems.some((problem) => problem.includes(needle)), problems.join(' / ') || 'nothing was reported');
}

async function partialTests(): Promise<void> {
  section('Site pages: shared partials');
  const append = (rel: string, extra: string) => (siteDir: string): void => fs.appendFileSync(path.join(siteDir, rel), extra);
  const missing = await build(append('support.html', '<!--INCLUDE:nowhere.html-->'));
  check('a page including a partial that does not exist fails the build, naming both', !missing.result.ok && missing.result.reason.includes('support.html') && missing.result.reason.includes('nowhere.html'), JSON.stringify(missing.result));
  const legal = await build(append('privacy.html', '<!--INCLUDE:nowhere.html-->'));
  check('  a legal page too', !legal.result.ok && legal.result.reason.includes('privacy.html') && legal.result.reason.includes('nowhere.html'), JSON.stringify(legal.result));
  const misspelt = await build(append('support.html', '/*INCLUDE:Base.css*/'));
  check('a misspelt style marker fails the build', !misspelt.result.ok && misspelt.result.reason.includes('INCLUDE marker was left unrendered'), JSON.stringify(misspelt.result));
  const nested = await build(append('partials/footer.html', '<!--INCLUDE:base.css-->'));
  check('a partial that includes another fails the build', !nested.result.ok && nested.result.reason.includes('INCLUDE marker was left unrendered'), JSON.stringify(nested.result));
}

export async function runSitePagesTests(): Promise<void> {
  section('Site pages: the homepage, and being found and shared');
  const { result, site } = await build();
  check('the site builds', result.ok, JSON.stringify(result));
  const testFlight = TESTFLIGHT.exec(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'))?.[0] ?? '(no TestFlight link in README.md)';

  eq('the partials are not published', [...site.keys()].filter((file) => file.includes('partials')), []);
  for (const file of ROOT_FILES) check(`${file} is published at the root as it is`, site.get(file)?.equals(fs.readFileSync(path.join(SITE_DIR, file))) === true);

  eq('each page to be found has its title, description, canonical address and share tags; the others are noindex', findabilityProblems(site), []);
  caught('a canonical address on another host', findabilityProblems(edited(site, 'index.html', `rel="canonical" href="${WEB_ORIGIN}/"`, 'rel="canonical" href="https://elsewhere.example.test/"')), 'canonical is https://elsewhere');
  caught('a missing share image', findabilityProblems(edited(site, 'beta.html', '/assets/share.png', '/assets/gone.png')), 'not published');
  caught('an indexable thanks page', findabilityProblems(edited(site, 'beta-thanks.html', 'content="noindex"', 'content="all"')), 'beta-thanks.html is not marked noindex');

  eq('robots.txt keeps nobody out and names the sitemap, which lists the pages to be found', crawlFileProblems(site), []);
  caught('a robots.txt that shuts crawlers out', crawlFileProblems(edited(site, 'robots.txt', 'Allow: /', 'Disallow: /')), 'keeps a crawler out');
  caught('a sitemap without the homepage', crawlFileProblems(edited(site, 'sitemap.xml', `<loc>${WEB_ORIGIN}/</loc>`, '<loc></loc>')), 'sitemap.xml misses');

  eq('every link inside the site lands, and every picture is the site\'s own with its size and alt text', linkProblems(site), []);
  caught('a link to a part that is gone', linkProblems(edited(site, 'beta.html', 'id="android"', 'id="droid"')), 'has no #android');
  caught('a picture from another site', linkProblems(edited(site, 'beta.html', 'src="/assets/beta-qr.svg"', 'src="https://cdn.example.test/qr.svg"')), 'which the CSP refuses');

  check(`the homepage and its pictures stay under ${HOMEPAGE_BUDGET_BYTES} bytes`, homepageBytes(site) < HOMEPAGE_BUDGET_BYTES, `${homepageBytes(site)} bytes`);

  section('Site pages: the ways into the beta');
  eq('/ and /beta link the open TestFlight beta; /beta links the testers group, then the Play test', wayInProblems(site, testFlight), []);
  caught('a beta page without the TestFlight link', wayInProblems(edited(site, 'beta.html', testFlight, '#news'), testFlight), 'beta.html does not link https://testflight');
  caught('a beta page without the testers group', wayInProblems(edited(site, 'beta.html', TESTERS_GROUP, '#news'), testFlight), 'testers group');
  eq('no page promises an invitation or claims what Whim does not do', untrueClaims(site), []);
  caught('the old Google Play promise', untrueClaims(edited(site, 'beta-thanks.html', '</main>', '<p>You\'ll get a Google Play invite at the email address you gave us.</p></main>')), 'Google Play invite');

  section('Site pages: the shared styles use the design tokens');
  const css = fs.readFileSync(path.join(SITE_DIR, 'partials', 'base.css'), 'utf8');
  eq('every colour in base.css is the token of its name, light and dark', colourProblems(css), []);
  caught('a dark colour off its token', colourProblems(css.replace(`--bg: ${COLORS.dark.bg}`, '--bg: #000000')), 'dark --bg is #000000');

  await partialTests();
}
