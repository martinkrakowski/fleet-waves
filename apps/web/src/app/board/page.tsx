import { createFleetWebApiClient } from "../../lib/api-client";
import { BoardView } from "./board-view";
import { loadBoardData } from "./live";

export const dynamic = "force-dynamic";

export default async function BoardPage() {
  const result = await loadBoardData(createFleetWebApiClient());
  return <BoardView result={result} />;
}
