import { useParams } from "@tanstack/react-router";
import { PlayScreen } from "../play/PlayScreen";

export function CabPage() {
  const { feed } = useParams({ from: "/cab/$feed" });
  return <PlayScreen feed={feed} />;
}
