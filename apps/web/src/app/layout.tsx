import { Suspense, type ReactNode } from "react";
import { Footer } from "../shell/footer";
import { Sidebar } from "../shell/sidebar";
import { Topbar } from "../shell/topbar";
import { loadProjectNav } from "../shell/project-nav-data";
import { loadQuestionSummary } from "../shell/server-reads";
import { loadOrchestratorPresence } from "./orchestrators/live";
import { openQuestionCount } from "./questions/summary";
import "./globals.css";

/**
 * Synchronous pre-paint theme resolution. Runs before first paint so the
 * active palette (`:root[data-theme]` token blocks in globals.css) matches
 * the operator's persisted choice (`localStorage` key `theme`) or, absent
 * one, their OS preference, defaulting to light.
 */
const THEME_INIT_SCRIPT = `(function(){try{var stored=localStorage.getItem("theme");var sysDark=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches;var theme=stored==="dark"||stored==="light"?stored:(sysDark?"dark":"light");document.documentElement.dataset.theme=theme;}catch(e){document.documentElement.dataset.theme="light";}})();`;

export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [nav, questions, orchestratorPresence] = await Promise.all([
    loadProjectNav(),
    loadQuestionSummary(),
    loadOrchestratorPresence(),
  ]);
  const openQuestions = openQuestionCount(questions);
  // TD5a-w reads GET /v1/todo and passes counts.total
  const openTodos: number | null = null;

  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <a className="skip-link" href="#main-content">
          Skip to content
        </a>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <div className="app-shell">
          <Sidebar
            nav={nav}
            openQuestions={openQuestions}
            openTodos={openTodos}
          />
          <div className="main">
            <Topbar orchestratorPresence={orchestratorPresence} />
            <main id="main-content" className="page-wrapper" tabIndex={-1}>
              <Suspense fallback={null}>{children}</Suspense>
            </main>
            <Footer />
          </div>
        </div>
      </body>
    </html>
  );
}