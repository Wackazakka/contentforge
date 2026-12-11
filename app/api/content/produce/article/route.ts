import { NextRequest, NextResponse } from 'next/server'
import { innloggetBruker } from '@/lib/innlogget'
import { eierProdukt } from '@/lib/eierskap'
import { createClient } from '@supabase/supabase-js'
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import { randomUUID } from 'crypto'
import { checkAndDeductCredits } from '@/lib/credits'
import { compositeLogoOnImage } from '@/lib/image-logo'

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY
const OPENAI_API_KEY = process.env.OPENAI_API_KEY
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const R2_ENDPOINT = process.env.R2_ENDPOINT
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || 'contentforge-assets'
const R2_PUBLIC_URL = process.env.R2_PUBLIC_URL || 'https://pub-5dcdfe9305a740febc87568c9ccb40a6.r2.dev'

const isValidUuid = (str: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)

// Slug for UTM-kampanje: ASCII, små bokstaver, bindestreker, maks 60 tegn
function slugify(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/æ/g, 'ae').replace(/ø/g, 'o').replace(/å/g, 'a')
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // fjern øvrige aksenter
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'artikkel'
}

// Bygg UTM-tagget URL for per-artikkel-attribusjon i Plausible.
// utm_source = plattform (facebook/linkedin/x), utm_medium = article, utm_campaign = tittel-slug.
function buildTaggedUrl(websiteUrl: string, platform: string, topic: string): string {
  const base = websiteUrl.trim().startsWith('http') ? websiteUrl.trim() : `https://${websiteUrl.trim()}`
  try {
    const u = new URL(base)
    u.searchParams.set('utm_source', platform || 'facebook')
    u.searchParams.set('utm_medium', 'article')
    u.searchParams.set('utm_campaign', slugify(topic))
    return u.toString()
  } catch {
    return base
  }
}

// Only needs Claude time (~10s)
export const maxDuration = 60

interface GenerateArticleRequest {
  productId: string
  campaignId: string
  topic: string
  platform: string
  logoUrl?: string
  imageStyle?: string
  includeLink?: boolean
  websiteUrl?: string
  ctaText?: string
}

async function generateArticleContent(
  topic: string,
  platform: string,
  includeLink?: boolean,
  websiteUrl?: string,
  ctaText?: string
): Promise<{ title: string; content: string }> {
  const platformGuides: Record<string, string> = {
    facebook:
      'Write for Facebook: engaging, conversational, with emojis. Do NOT use hashtags — they read as dated on Facebook.',
    linkedin:
      'Write for LinkedIn: professional, insightful, thought-leadership style. No excessive emojis. START WITH A STRONG OPENING SENTENCE that grabs attention - do not begin mid-sentence. Make the first sentence compelling and complete.',
    x: 'Write for X/Twitter: concise (under 280 chars per tweet), punchy, with relevant hashtags.',
  }

  const prompt = `Generate a ${platform} article about: "${topic}"

Write in the same language as the topic above. If the topic is in English, write in English. If it is in Norwegian, write in Norwegian. Match the language naturally.

Be specific and concrete — mention real names, models, and examples where you know them. If you are genuinely uncertain about a specific fact (an exact number, date, or technical detail), acknowledge it briefly, but do not let uncertainty stop you from writing a specific, engaging article. Vague articles that avoid all concrete details are unhelpful.

${platformGuides[platform] || 'Write engaging content'}

Return JSON with:
{
  "title": "Article title",
  "content": "Full article content optimized for ${platform}"
}`

  // If no fixed CTA, ask Claude for a natural closing sentence WITHOUT a URL —
  // we append the UTM-tagged link in code afterwards (Claude can't reproduce a long
  // tracking URL reliably, and it looks unnatural in prose).
  let finalPrompt: string
  if (includeLink && websiteUrl && !ctaText?.trim()) {
    const closeGuides: Record<string, string> = {
      facebook: 'End the article with a single natural, unforced closing sentence inviting the reader to check it out — but do NOT write any web address or link; one will be added automatically.',
      linkedin: 'Close with one understated sign-off sentence — but do NOT write any web address or link; one will be added automatically.',
      x: 'Keep it punchy — but do NOT write any web address or link; one will be added automatically.',
    }
    finalPrompt = prompt + '\n\n' + (closeGuides[platform] || '')
  } else {
    finalPrompt = prompt
  }

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY || '',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096, // 1024 truncated longer articles mid-JSON → "No JSON found"
      messages: [{ role: 'user', content: finalPrompt }],
    }),
  })

  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(`Claude API error: ${response.status} — ${JSON.stringify(err)}`)
  }

  const data = await response.json()
  const text = data.content?.[0]?.text
  if (!text) throw new Error('No content in Claude response')

  const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim()
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/)
  if (!jsonMatch) throw new Error('No JSON found in Claude response')

  const parsed = JSON.parse(jsonMatch[0])

  // Append the UTM-tagged link verbatim in code — never rely on Claude for the URL.
  // The tagged URL on its own line makes Facebook/LinkedIn render it as a clickable
  // link AND lets Plausible attribute the visit to this exact article (utm_campaign).
  if (includeLink && websiteUrl?.trim()) {
    const taggedUrl = buildTaggedUrl(websiteUrl, platform, topic)
    const ctaSuffix = ctaText?.trim() ? `${ctaText.trim()}\n${taggedUrl}` : taggedUrl
    // Use a separator marker so the UI can style the CTA differently
    parsed.content = (parsed.content as string).trimEnd() + '\n\n---CTA---\n' + ctaSuffix
  }

  return parsed
}

// Called directly (no CDN), so high quality is fine — takes 30-45s
async function generateAndSaveImage(articleId: string, topic: string, productId: string, logoUrl?: string): Promise<void> {
  console.log(`[article-produce] [after] Generating image for: "${topic}"`)

  // 1. Call OpenAI directly
  const openaiRes = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: 'gpt-image-2', // gpt-image-1 og 1.5 fjernet; se generate-image/route.ts
      output_format: 'png',
      prompt:
        `Create a clean editorial illustration for an article about: ${topic}. ` +
        'Style: modern digital illustration with bold colors and clean lines. ' +
        'Conceptual and metaphorical — avoid photorealism. ' +
        'Think magazine cover art or editorial infographic style. ' +
        'No text, letters, words, or typography in the image.',
      n: 1,
      size: '1024x1024',
      quality: 'high',
    }),
  })

  if (!openaiRes.ok) {
    const err = await openaiRes.json().catch(() => ({}))
    throw new Error(`OpenAI error: ${openaiRes.status} — ${JSON.stringify(err)}`)
  }

  const imageData = await openaiRes.json()
  const b64 = imageData.data?.[0]?.b64_json
  if (!b64) throw new Error('No b64_json in OpenAI response')

  let imageBuffer: Buffer = Buffer.from(b64, 'base64') as Buffer
  console.log(`[article-produce] [after] Image received (${(imageBuffer.byteLength / 1024).toFixed(0)}KB)`)

  // Composite product logo if provided from frontend
  if (logoUrl) {
    console.log(`[article-produce] [after] Compositing logo: ${logoUrl}`)
    imageBuffer = await compositeLogoOnImage(imageBuffer, logoUrl) as Buffer
  }

  // 2. Upload to R2 directly
  const s3 = new S3Client({
    region: 'auto',
    endpoint: R2_ENDPOINT,
    credentials: {
      accessKeyId: R2_ACCESS_KEY_ID || '',
      secretAccessKey: R2_SECRET_ACCESS_KEY || '',
    },
  })

  const fileName = `${randomUUID()}.png`
  const key = `images/articles/${fileName}`
  await s3.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
    Body: imageBuffer,
    ContentType: 'image/png',
  }))

  const imageUrl = `${R2_PUBLIC_URL}/${key}`
  console.log(`[article-produce] [after] Uploaded to R2: ${imageUrl.substring(0, 60)}`)

  // 3. Update article in Supabase
  const supabase = createClient(SUPABASE_URL || '', SUPABASE_SERVICE_ROLE_KEY || '')

  const { error } = await supabase
    .from('articles')
    .update({ image_urls: [imageUrl] })
    .eq('id', articleId)

  if (error) {
    console.error(`[article-produce] [after] Supabase update failed:`, error)
  } else {
    console.log(`[article-produce] [after] ✅ Article ${articleId} updated with image`)
  }

  // 4. Also store in asset_banks
  try {
    await supabase.from('asset_banks').insert({
      product_id: productId,
      bank_type: 'image',
      name: `Article image - ${topic.substring(0, 50)}`,
      asset_url: imageUrl,
      asset_type: 'image',
    })
  } catch (_) {} // non-fatal
}

export async function POST(request: NextRequest) {
  try {
    const body: GenerateArticleRequest & { userId?: string } = await request.json()
    const { productId, campaignId, topic, platform, logoUrl, imageStyle, includeLink, websiteUrl } = body

    if (!productId || !campaignId || !topic || !platform) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
    }
    // 🔑 Brukeren fra sesjonen, aldri fra klienten (25.10). Før kunne hvem som
    // helst oppgi en vilkårlig bruker-id.
    const bruker = await innloggetBruker(request)
    if (!bruker) return NextResponse.json({ error: 'Ikke innlogget' }, { status: 401 })
    const userId = bruker.id
    if (!(await eierProdukt(userId, String(productId)))) return NextResponse.json({ error: 'Produktet tilhører ikke deg' }, { status: 403 })

    if (userId) {
      const credit = await checkAndDeductCredits(
        userId,
        'article_generation',
        `Artikkel — ${platform}: ${topic.slice(0, 50)}`
      )
      if (!credit.ok) {
        return NextResponse.json({ error: credit.error }, { status: 402 })
      }
    }

    const { ctaText } = body
    const supabase = createClient(SUPABASE_URL || '', SUPABASE_SERVICE_ROLE_KEY || '')

    // Create the article row up front with a placeholder; the background function fills
    // title + content (then triggers the image). This keeps the slow Claude call OFF the
    // synchronous CDN function, so long articles (esp. LinkedIn) never time out the gateway.
    const articleId = randomUUID()
    const { error: insertError } = await supabase.from('articles').insert({
      id: articleId,
      product_id: productId,
      campaign_id: isValidUuid(campaignId) ? campaignId : null,
      title: topic,
      platform,
      content: '',
      image_urls: [],
    })

    if (insertError) {
      throw new Error(`Database insert failed: ${(insertError as any).message}`)
    }

    // Trigger the article Background Function (Claude + image) — returns 202 immediately.
    const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://contentforge-610.netlify.app'
    fetch(SITE_URL + '/.netlify/functions/generate-article-background', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cron-secret': process.env.CRON_SECRET || '' },
      body: JSON.stringify({ articleId, topic, platform, includeLink, websiteUrl, ctaText, productId, logoUrl: logoUrl || null, imageStyle: imageStyle || 'magasin' }),
    }).catch(() => {})

    console.log(`[article-produce] Queued ${platform} article ${articleId}: "${topic}"`)

    // Return immediately — content + image arrive in the DB within ~30-60s (poll the row).
    return NextResponse.json({
      success: true,
      article: {
        id: articleId,
        platform,
        title: topic,
        content: '',
        image_url: '',
        pending: true,
      },
    })
  } catch (error) {
    console.error('[article-produce] Error:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to generate article' },
      { status: 500 }
    )
  }
}
