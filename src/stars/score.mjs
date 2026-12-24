import { cleanText, safeHost, sanitizeProfileText } from "./sanitize.mjs";

export const SCORING_VERSION = 1;

const PERSONAL_HOST_EXACT = new Set([
  "github.com",
  "github.io",
  "gitlab.com",
  "gitlab.io",
  "medium.com",
  "substack.com",
  "dev.to",
  "hashnode.dev",
  "linktr.ee",
  "bio.link",
  "twitter.com",
  "x.com",
  "linkedin.com",
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "facebook.com",
  "reddit.com",
  "t.co",
  "bit.ly",
  "gmail.com",
  "outlook.com",
  "proton.me",
  "notion.site",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "herokuapp.com",
  "wordpress.com",
  "blogspot.com",
  "tumblr.com",
]);

const PERSONAL_HOST_SUFFIXES = [
  ".github.io",
  ".gitlab.io",
  ".vercel.app",
  ".netlify.app",
  ".pages.dev",
  ".notion.site",
  ".substack.com",
  ".hashnode.dev",
  ".blogspot.com",
  ".wordpress.com",
  ".carrd.co",
];

const EXEC_ROLE_RE = /\b(?:co-?founder|founder|ceo|cto|cpo|coo|chief\s+(?:executive|technology|product|operating|ai)\s+officer|managing\s+partner|general\s+partner)\b/i;
const ENG_LEADER_RE = /\b(?:vp\s+(?:of\s+)?(?:eng|engineering|product|ai|growth|sales)|head\s+of\s+(?:eng|engineering|product|ai|growth|platform|infra|data)|director\s+of\s+(?:eng|engineering|product|ai)|staff\s+engineer|principal\s+engineer|engineering\s+manager|tech\s+lead|architect)\b/i;
const BUILDER_GTM_RE = /\b(?:devrel|developer\s+(?:advocate|relations)|product\s+manager|ai\s+engineer|ml\s+engineer|founding\s+engineer|gtm|growth\s+engineer|solutions\s+architect)\b/i;
const BOT_LOGIN_RE = /(?:\[bot\]|-bot|_bot)$/i;

export function isNonPersonalDomain(host) {
  if (!host) return false;
  const h = host.toLowerCase().replace(/^www\./, "");
  if (PERSONAL_HOST_EXACT.has(h)) return false;
  return !PERSONAL_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix));
}

export function scoreStargazer(profile, { nowMs = Date.now() } = {}) {
  const login = cleanText(profile?.login, 60);
  const name = sanitizeProfileText(profile?.name, 80);
  const company = sanitizeProfileText(profile?.company, 80);
  const bio = sanitizeProfileText(profile?.bio, 160);
  const location = sanitizeProfileText(profile?.location, 80);
  const twitter = sanitizeProfileText(profile?.twitterUsername, 40).replace(/^@+/, "");
  const websiteHost = safeHost(profile?.websiteUrl);
  const followers = Number.isFinite(Number(profile?.followers)) ? Math.max(0, Math.floor(Number(profile.followers))) : 0;
  const publicRepos = Number.isFinite(Number(profile?.publicRepos)) ? Math.max(0, Math.floor(Number(profile.publicRepos))) : 0;
  const activityAt = typeof profile?.starredAt === "string" && profile.starredAt ? profile.starredAt : null;
  const createdAt = typeof profile?.createdAt === "string" && profile.createdAt ? profile.createdAt : null;
  const signalSource = cleanText(profile?.signalSource || "stargazer", 20) || "stargazer";
  const starredAt = signalSource === "stargazer" ? activityAt : null;

  const isBot =
    String(profile?.type || "").toLowerCase() === "bot" ||
    BOT_LOGIN_RE.test(login);

  if (isBot) {
    return {
      login,
      name,
      company,
      bio,
      location,
      websiteHost,
      twitter,
      followers,
      publicRepos,
      starredAt,
      activityAt,
      createdAt,
      signalSource,
      score: 0,
      tier: "cold",
      reasons: ["Bot account"],
    };
  }

  let score = 0;
  const reasons = [];

  if (company) {
    score += 18;
    if (company.startsWith("@") && company.length >= 2) {
      score += 8;
      reasons.push(`Company org ${company}`);
    } else {
      reasons.push(`Company: ${company}`);
    }
  }

  const roleText = `${bio} ${company}`.trim();
  if (roleText) {
    if (EXEC_ROLE_RE.test(roleText)) {
      score += 30;
      reasons.push("Founder or C-level bio");
    } else if (ENG_LEADER_RE.test(roleText)) {
      score += 22;
      reasons.push("Engineering or product leadership bio");
    } else if (BUILDER_GTM_RE.test(roleText)) {
      score += 14;
      reasons.push("AI/DevRel/GTM builder bio");
    }
  }

  if (websiteHost && isNonPersonalDomain(websiteHost)) {
    score += 16;
    reasons.push(`Company domain (${websiteHost})`);
  }

  if (twitter) {
    score += 6;
    reasons.push("Public X profile");
  }

  if (followers >= 10) {
    const followerPts = Math.min(16, Math.round(Math.log10(followers + 1) * 6));
    score += followerPts;
    reasons.push(`${followers} followers`);
  }

  if (publicRepos >= 5) {
    score += 4;
  }

  if (createdAt) {
    const createdMs = Date.parse(createdAt);
    if (Number.isFinite(createdMs)) {
      const ageDays = (nowMs - createdMs) / 86_400_000;
      if (ageDays < 30) {
        score -= 25;
        reasons.push("New account (<30d)");
      } else if (ageDays >= 365) {
        score += 8;
      }
    }
  }

  const isEmpty = !name && !company && !bio && !websiteHost && !twitter;
  if (isEmpty) {
    score -= 20;
    reasons.push("Empty profile");
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const tier = clamped >= 65 ? "hot" : clamped >= 35 ? "warm" : "cold";

  return {
    login,
    name,
    company,
    bio,
    location,
    websiteHost,
    twitter,
    followers,
    publicRepos,
    starredAt,
    activityAt,
    createdAt,
    signalSource,
    score: clamped,
    tier,
    reasons: reasons.length ? reasons : ["Minimal public signals"],
  };
}

export function sortScoredStargazers(items) {
  return [...items].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aIso = a.activityAt || a.starredAt;
    const bIso = b.activityAt || b.starredAt;
    const aParsed = aIso ? Date.parse(aIso) : NaN;
    const bParsed = bIso ? Date.parse(bIso) : NaN;
    const aTime = Number.isFinite(aParsed) ? aParsed : 0;
    const bTime = Number.isFinite(bParsed) ? bParsed : 0;
    if (bTime !== aTime) return bTime - aTime;
    return a.login.localeCompare(b.login);
  });
}
