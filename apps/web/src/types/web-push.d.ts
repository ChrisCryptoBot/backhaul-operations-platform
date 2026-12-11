/** Only what the desk uses of web-push 3.6.7, which has no types of its own (src/server/push/send.ts). */
declare module "web-push" {
  type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };
  type Options = { vapidDetails: { subject: string; publicKey: string; privateKey: string }; TTL?: number; urgency?: "very-low" | "low" | "normal" | "high"; contentEncoding?: "aes128gcm" };
  type RequestDetails = { method: "POST"; headers: Record<string, string | number>; body: Buffer; endpoint: string };
  const webpush: {
    generateRequestDetails(subscription: Subscription, payload: string, options: Options): RequestDetails;
    generateVAPIDKeys(): { publicKey: string; privateKey: string };
  };
  export default webpush;
}
