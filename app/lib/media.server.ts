import type { Admin } from "./exporter.server";

/** Etsy accepts listing videos up to 100 MB; Shopify's limit is higher, so this one limit fits both ways. */
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

async function download(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const size = Number(res.headers.get("content-length") || 0);
  if (size > MAX_VIDEO_BYTES) throw new Error("the video is larger than 100 MB");
  const blob = await res.blob();
  if (blob.size > MAX_VIDEO_BYTES) throw new Error("the video is larger than 100 MB");
  return blob;
}

/**
 * Copy a video from a public URL into Shopify's staging storage. Returns the resourceUrl to use as a
 * product file's originalSource (Shopify can't fetch videos from outside URLs itself).
 */
export async function stageVideo(admin: Admin, url: string, filename: string) {
  const blob = await download(url);
  const mimeType = blob.type && blob.type.startsWith("video/") ? blob.type : "video/mp4";
  const res = await admin.graphql(
    `#graphql
    mutation MakerMoveStageVideo($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets { url resourceUrl parameters { name value } }
        userErrors { field message }
      }
    }`,
    {
      variables: {
        input: [{ resource: "VIDEO", filename, mimeType, fileSize: String(blob.size), httpMethod: "POST" }],
      },
    },
  );
  const json = (await res.json()) as {
    data?: {
      stagedUploadsCreate: {
        stagedTargets: { url: string; resourceUrl: string; parameters: { name: string; value: string }[] }[];
        userErrors: { message: string }[];
      };
    };
    errors?: unknown;
  };
  if (!json.data) throw new Error("Shopify API error: " + JSON.stringify(json.errors));
  const { stagedTargets, userErrors } = json.data.stagedUploadsCreate;
  if (userErrors.length || !stagedTargets[0]) throw new Error(userErrors.map((e) => e.message).join("; ") || "No upload target");
  const target = stagedTargets[0];

  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append("file", blob, filename); // the file must come after the signed parameters
  const upload = await fetch(target.url, { method: "POST", body: form });
  if (!upload.ok) throw new Error(`video upload failed (${upload.status})`);
  return target.resourceUrl;
}

export type VideoSource = { url: string; mimeType: string; format: string; height: number; fileSize?: number | null };

/** The MP4 rendition to send to Etsy: the sharpest one up to 1080p that is under Etsy's size limit. */
export function pickVideoSource(sources: VideoSource[]) {
  return (
    sources
      .filter((s) => (s.format === "mp4" || s.mimeType === "video/mp4") && (!s.fileSize || s.fileSize <= MAX_VIDEO_BYTES))
      .sort((a, b) => (a.height <= 1080 ? 0 : 1) - (b.height <= 1080 ? 0 : 1) || b.height - a.height)[0] ?? null
  );
}

/** Download a Shopify video rendition for uploading elsewhere. */
export const downloadVideo = download;
