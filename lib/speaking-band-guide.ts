// lib/speaking-band-guide.ts
//
// Band-by-band guide for the Speaking feedback, in the same shape as the public IELTS
// "understand your band score" pages: what a test taker at that band can typically do, then
// "How to improve" to move up. The wording is our own plain-English version of the public band
// descriptors (it does not copy the official text), and it is the same for every student at that
// band, so it never depends on what the AI model says.
//
// Client-safe on purpose (no server imports): the feedback screen imports it too.

export type BandGuide = { band: number; level: string; describes: string; howToImprove: string };

const GUIDE: Record<number, Omit<BandGuide, "band">> = {
  9: {
    level: "Expert",
    describes:
      "Test takers at this band speak fluently, with only rare repetition or self-correction, and any hesitation is about what to say, not how to say it. Speech is fully coherent and well organised. They use vocabulary precisely and flexibly on every topic, and their grammar is accurate apart from very rare slips. Pronunciation is clear and natural throughout.",
    howToImprove:
      "You are already at the top of the scale. Keep your English sharp: speak with different kinds of people in different situations, listen to fast natural speech such as interviews and podcasts, and keep recording yourself so the few slips that remain are caught early.",
  },
  8: {
    level: "Very good",
    describes:
      "Test takers at this band speak fluently, with only occasional repetition or self-correction; when they hesitate it is usually to find the right idea. Ideas are developed clearly and logically. They use a wide range of vocabulary flexibly, including less common and idiomatic items, with only small slips. They use a wide range of structures flexibly, and most sentences are error-free. Pronunciation is easy to understand throughout.",
    howToImprove:
      "Work on precision and naturalness. Choose the most exact word instead of a good-enough one, learn natural word partnerships (collocations), and vary your rhythm and intonation to sound more natural. Review the few mistakes in your Mistake Log, because at this level they are what separates 8 from 9.",
  },
  7: {
    level: "Good",
    describes:
      "Test takers at this band can speak at length without much effort, although some hesitation, repetition or self-correction can still appear. They use a range of linking words to connect ideas. They talk about many topics with flexible vocabulary, including some less common and idiomatic expressions, and paraphrase effectively. They use a range of complex structures with some flexibility; many sentences are error-free, but some mistakes remain. Pronunciation is clear, with a few mispronounced words that do not stop them being understood.",
    howToImprove:
      "Aim for consistency. Make your accuracy as good in complex sentences as in simple ones, and replace repeated everyday words with more precise or idiomatic choices. Keep going on the same idea for longer without restarting, and use your Mistake Log to remove the errors that keep coming back.",
  },
  6: {
    level: "Competent",
    describes:
      "Test takers at this band can usually speak at length, although they are sometimes less clear or fluent because of repetition, self-correction, or stopping to search for a word or a grammar form. Speech is generally organised and ideas are generally linked, with some errors. They have enough vocabulary to discuss topics clearly and can usually paraphrase well. They use simple and complex structures, but with a limited range, and complex structures often contain errors, although they are usually easy to understand. Pronunciation can be clear, but there may be problems.",
    howToImprove:
      "Talk about more abstract and more difficult topics, and keep each answer going: give a reason, an example, and a comparison. Try to say what you mean as accurately as you can, using the best words you know, and join short sentences with linking words (because, although, which, so that) so the point is clearer. Learn new words inside whole phrases, and listen to natural English to pick up rhythm and the words speakers stress.",
  },
  5: {
    level: "Modest",
    describes:
      "Test takers at this band can keep going, but they depend on repetition, self-correction and slow speech to do it, and they often use the same linking words. Simple sentences are mostly managed, but complex language is much weaker. They have enough vocabulary for familiar topics, but it is limited for unfamiliar ones, and their attempts to paraphrase have mixed success. Basic structures are mostly accurate; complex structures are attempted but with errors that sometimes cause difficulty. Pronunciation is understandable, with some unclear words.",
    howToImprove:
      "Build the length and flow of your answers: answer the question, give a reason, then add an example, every time. Practise speaking for one to two minutes on everyday topics without stopping to restart. Add one new linking word and one new sentence pattern each week (for example 'If I had… I would…'), and learn the vocabulary of common topics such as work, study, family, travel and technology.",
  },
  4: {
    level: "Limited",
    describes:
      "Test takers at this band can answer, but they cannot always keep going without noticeable pauses and self-correction. They link ideas with only basic connectors and sometimes lose the thread. Their vocabulary is enough for familiar topics, but they make word errors on anything unfamiliar. They use basic sentence forms with some accuracy, but errors in longer sentences often cause misunderstanding. Pronunciation is limited, and some words are hard to understand.",
    howToImprove:
      "Speak every day, even for two minutes, and record yourself. Learn the most common 1,000 words well and practise short, correct sentences first (subject + verb + object), then extend them with 'and', 'but' and 'because'. Study the verb tenses you use most often, and work through your Mistake Log one correction at a time, saying each corrected sentence aloud.",
  },
  3: {
    level: "Beginner",
    describes:
      "Test takers at this level speak in very short, often broken answers with long pauses. They use a small set of basic words and memorised phrases, make errors in most sentences, and are often difficult to understand.",
    howToImprove:
      "Start with the basics and build a daily habit: learn common words and phrases for everyday topics, copy and repeat short model sentences aloud, and practise answering simple questions about yourself in full sentences. Use your Mistake Log to repeat each corrected sentence, and ask your teacher to help you choose a few patterns to master first.",
  },
};

/** The guide entry for an overall band (any 1-9, halves allowed); bands below 3 use the beginner entry. */
export function bandGuideFor(band: number): BandGuide {
  const whole = Math.min(9, Math.max(3, Math.floor(band)));
  return { band, ...GUIDE[whole] };
}

export type MistakeCategoryKey = "grammar" | "vocabulary" | "fluency" | "coherence" | "pronunciation";

export const CATEGORY_LABEL: Record<MistakeCategoryKey, string> = {
  grammar: "Grammar",
  vocabulary: "Vocabulary",
  fluency: "Fluency",
  coherence: "Coherence",
  pronunciation: "Pronunciation",
};

/** One concrete method per category, shown for the categories the student made the most mistakes in. */
export const CATEGORY_METHOD: Record<MistakeCategoryKey, string> = {
  grammar:
    "Pick the 2–3 grammar patterns that repeat most (a tense, articles, prepositions). Read each corrected sentence aloud three times, then say two new sentences about your own life using the same pattern.",
  vocabulary:
    "Replace each wrong or vague word with the corrected one. Learn it inside the whole phrase (collocation), then use it in a new sentence aloud, and use it again in your next session.",
  fluency:
    "Re-say each corrected line smoothly, without restarting or repeating a word. Then record 60 seconds on the same topic and listen back for repeated words and false starts.",
  coherence:
    "Practise answering in the order answer → reason → example, adding one linking word (because, for example, however) for each idea. Keep to the question.",
  pronunciation:
    "Use Listen and Try it on each word, then say it five times inside a short sentence. Start with the sound that appears most often.",
};

/** The routine the student follows with their Mistake Log. Same for everyone, so it stays professional and predictable. */
export const MISTAKE_LOG_STEPS: readonly string[] = [
  "Open your Mistake Log and start with the category that has the most entries.",
  "Read the wrong version and the corrected version side by side. Say the corrected sentence aloud three times.",
  "Write two new sentences of your own that use the same correction, then say them aloud.",
  "Use the same words or structure in your next Speaking Club session, then check the log: a mistake that does not come back is fixed.",
];
