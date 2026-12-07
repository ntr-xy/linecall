// The feed's own player, embedded (never rehosted) and never covered: nothing is drawn over it (see Crt).
export function FeedVideo({ youtubeId, title }: { youtubeId: string; title: string }) {
  const src = `https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1&mute=1&playsinline=1&rel=0`;
  return (
    <iframe
      src={src}
      title={title}
      allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
      allowFullScreen
      referrerPolicy="strict-origin-when-cross-origin"
      className="absolute inset-0 h-full w-full border-0"
    />
  );
}
