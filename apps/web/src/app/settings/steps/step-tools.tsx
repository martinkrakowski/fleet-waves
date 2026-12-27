"use client";

import { Card, Fact } from "@fleet/ui";

import type { SetupDetection } from "../setup-types";
import { toolReport } from "./host-helpers";

/** Read-only: it shows the detection answer and changes nothing. */
export function StepTools({ detection }: { readonly detection: SetupDetection | null }) {
  const report = toolReport(detection);
  if (!report.detected) {
    return (
      <section>
        <h2>Tools</h2>
        <p>Tools have not been detected.</p>
      </section>
    );
  }
  return (
    <section>
      <h2>Tools</h2>
      <Card padded title="Platform tools">
        {report.platformTools.map((tool) => (
          <p key={tool.name}>
            <Fact state={tool.present ? "yes" : "no"}>{tool.name}</Fact> {tool.present ? tool.version : "not found"}
          </p>
        ))}
      </Card>
      {report.tools.map((tool) => (
        <Card key={tool.id} padded title={tool.id}>
          <Fact state={tool.installed ? "yes" : "no"}>{tool.installed ? "installed" : "not found"}</Fact>
          {tool.installed && (
            <>
              <p>Version output: {tool.detectOutput}</p>
              <p>Sign-in: {tool.signIn}</p>
            </>
          )}
          {tool.loginCommand !== undefined && (
            <p>
              Run this in a terminal to sign in: <code>{tool.loginCommand}</code>
            </p>
          )}
        </Card>
      ))}
    </section>
  );
}
