// The feed's own player, embedded (never rehosted) and never covered: nothing is drawn over it (see Crt).
export function FeedVideo({ youtubeId, title }: { youtubeId: string; title: string }) {
  // Documented player parameters only (YouTube RMF: no changes beyond the API documentation): no control bar,
  // keyboard or fullscreen controls, no annotations, related videos from the same channel.
  const src = `https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1&mute=1&playsinline=1&controls=0&disablekb=1&fs=0&iv_load_policy=3&rel=0`;
  return (
    <iframe
      src={src}
      title={title}
      // No controls (controls=0, disablekb=1): nothing in it to operate, so the keyboard skips it instead of walking
      // through YouTube's own frame on the way to the deck.
      tabIndex={-1}
      allow="autoplay; encrypted-media; picture-in-picture"
      referrerPolicy="strict-origin-when-cross-origin"
      className="absolute inset-0 h-full w-full border-0"
    />
  );
}
