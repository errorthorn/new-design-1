// lib/quiz-diagnostics.ts
//
// Turns the raw errors the daily mistake-quiz generator can hit (Supabase, Gemini, network, bad output)
// into a stable problem code + a plain-language title + what to do about it. The result is stored with
// every failed run (quiz_generation_runs) and shown in the admin panel (Quiz page > Daily mistake quiz),
// so a failure points straight at its cause instead of a raw stack message.

export type QuizProblem = {
  code: string;
  title: string; // what went wrong, in plain words
  fix: string; // what to check or change
};

function statusOf(err: any, message: string): number | null {
  const s = Number(err?.status ?? err?.statusCode);
  if (Number.isFinite(s) && s > 0) return s;
  // @google/genai puts the HTTP code inside a JSON-looking message: {"error":{"code":429,...}}
  const m = message.match(/"code"\s*:\s*(\d{3})/) ?? message.match(/\b(?:status|got status)[:\s]+(\d{3})\b/i);
  return m ? Number(m[1]) : null;
}

/**
 * Classifies an error thrown during a generation run. `stage` is the step the run was on
 * (see RunDiag.stage in mistake-quiz-generator.ts).
 */
export function explainError(err: unknown, stage: string): QuizProblem {
  const e = err as any;
  const message = String(e?.message ?? e ?? "");
  const pgCode = typeof e?.code === "string" ? e.code : "";
  const status = statusOf(e, message);
  const geminiStage = stage === "gemini" || stage === "parse_response" || stage === "validate_questions";

  // ---- database (Supabase / PostgREST) ----
  if (pgCode === "42P01" || pgCode === "PGRST205" || /relation .* does not exist|could not find the table/i.test(message)) {
    return {
      code: "db_table_missing",
      title: "A database table the quiz needs does not exist",
      fix: "Run the latest sql/schema.sql in the Supabase SQL editor. The missing table is named in the error message.",
    };
  }
  if (pgCode === "42703" || pgCode === "PGRST204" || /column .* does not exist|could not find the '.*' column/i.test(message)) {
    return {
      code: "db_column_missing",
      title: "A database column the quiz needs does not exist",
      fix: "A migration has not been run on this database. Run the latest sql/schema.sql in the Supabase SQL editor. The missing column is named in the error message.",
    };
  }
  if (pgCode === "42501" || /permission denied|row-level security/i.test(message)) {
    return {
      code: "db_permission",
      title: "The database refused the write (permission denied)",
      fix: "Check that SUPABASE_SERVICE_ROLE_KEY in the server environment is the service_role key (not the anon key) and that it belongs to this project.",
    };
  }
  if (!geminiStage && (/invalid api key|jwt|apikey/i.test(message) || status === 401)) {
    return {
      code: "db_auth",
      title: "The database did not accept the server's key",
      fix: "Check NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the server environment: they must be from the same Supabase project.",
    };
  }
  if (pgCode === "23505") {
    return {
      code: "db_duplicate",
      title: "The database rejected a duplicate row",
      fix: "Run the generator again. If it keeps happening, a unique constraint on quizzes or quiz_questions clashes with the new rows; the error message names it.",
    };
  }
  if (pgCode === "23502" || pgCode === "23514" || pgCode === "22P02") {
    return {
      code: "db_bad_data",
      title: "The database rejected the quiz data (a required field is empty or has the wrong format)",
      fix: "The quizzes / quiz_questions table has a rule the generated data breaks. The error message names the column or constraint.",
    };
  }

  // ---- Gemini ----
  if (geminiStage || stage === "config") {
    if (status === 429 || /resource_exhausted|quota|rate limit/i.test(message)) {
      return {
        code: "gemini_quota",
        title: "Gemini's free quota or rate limit was reached",
        fix: "Wait and run again, or use a different key. GEMINI_MISTAKE_QUIZ_API_KEY has its own quota (see .env.example); check usage in Google AI Studio.",
      };
    }
    if (status === 401 || status === 403 || /api key not valid|permission_denied|api_key_invalid|unregistered caller/i.test(message)) {
      return {
        code: "gemini_key",
        title: "Gemini did not accept the API key",
        fix: "Check GEMINI_MISTAKE_QUIZ_API_KEY: it may be wrong, deleted, restricted, or its project may not have the Generative Language API enabled.",
      };
    }
    if (status === 404 || /is not found|not found for api version|model .* not found|not supported for generatecontent/i.test(message)) {
      return {
        code: "gemini_model",
        title: "The Gemini model name is not available",
        fix: "The model in GEMINI_TEXT_MODEL (default gemini-3.1-flash-lite) does not exist for this key. Set GEMINI_TEXT_MODEL to a model your key can use, and redeploy.",
      };
    }
    if (status === 400 || /invalid_argument|invalid argument|responseschema|response_schema/i.test(message)) {
      return {
        code: "gemini_bad_request",
        title: "Gemini rejected the request",
        fix: "Usually the model does not support structured (JSON schema) output, or the request is too large. Try another model in GEMINI_TEXT_MODEL. The error message has Gemini's own reason.",
      };
    }
    if (status === 500 || status === 502 || status === 503 || status === 504 || /unavailable|overloaded|deadline_exceeded/i.test(message)) {
      return {
        code: "gemini_overloaded",
        title: "Gemini was overloaded or temporarily down",
        fix: "This is on Google's side and usually passes. Run it again in a few minutes.",
      };
    }
    if (/not valid json/i.test(message)) {
      return /max_tokens|cut off/i.test(message)
        ? {
            code: "gemini_truncated",
            title: "Gemini's answer was cut off before it finished",
            fix: "The answer hit the output limit. Lower TARGET_QUESTION_COUNT in lib/mistake-quiz-generator.ts, or raise MAX_OUTPUT_TOKENS if the model allows more.",
          }
        : {
            code: "gemini_bad_json",
            title: "Gemini sent an answer that is not valid JSON",
            fix: "Run it again; it is retried once automatically. If it keeps happening, try another model in GEMINI_TEXT_MODEL. The start of the answer is saved in the run details.",
          };
    }
    if (/empty response/i.test(message)) {
      return {
        code: "gemini_empty",
        title: "Gemini returned nothing",
        fix: "The answer was blocked or empty (see the finish reason in the run details, e.g. SAFETY). Run it again; if it repeats, the mistake texts may be tripping a safety filter.",
      };
    }
    if (/only \d+ of \d+ questions were usable/i.test(message)) {
      return {
        code: "gemini_low_quality",
        title: "Gemini's questions were mostly unusable",
        fix: "Too many questions were dropped by the quality checks (the reasons are in the run details). Run it again, or try another model in GEMINI_TEXT_MODEL.",
      };
    }
    if (/no questions list/i.test(message)) {
      return {
        code: "gemini_bad_shape",
        title: "Gemini's answer had the wrong structure",
        fix: "Run it again; if it repeats, try another model in GEMINI_TEXT_MODEL.",
      };
    }
  }

  // ---- network (either side) ----
  if (/fetch failed|enotfound|etimedout|econnreset|econnrefused|socket hang up|network|timed out|timeout/i.test(message)) {
    return {
      code: "network",
      title: "A network call timed out or could not connect",
      fix: "The server could not reach Gemini or Supabase in time. Run it again; if it repeats, check the Vercel function logs and that both services are up.",
    };
  }

  return {
    code: "unknown",
    title: "An unexpected error",
    fix: `Open the Vercel function logs for this time and look for "[mistake-quiz-generator]". The step it stopped at was "${stage}". The raw error message is in the run details.`,
  };
}
