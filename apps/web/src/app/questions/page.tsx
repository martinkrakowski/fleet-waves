import { loadQuestions } from "./live";
import { QuestionsClient } from "./questions-client";

export const dynamic = "force-dynamic";

export default async function QuestionsPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly before?: string | string[] }>;
}) {
  const { before } = await searchParams;
  return (
    <QuestionsClient data={await loadQuestions(undefined, undefined, before)} />
  );
}
