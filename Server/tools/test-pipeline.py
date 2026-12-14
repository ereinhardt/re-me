#!/usr/bin/env python3
# ---------------------------------------------------------------------------
# Interactive matching pipeline tester.
#
# The pipeline itself lives in Node (../backend/matching.js), so this script starts
# a small Node bridge as a subprocess (models load once), then lets you type a
# message and press Enter to see all suggestions and the reply the server would
# send (marked with ">"). The reply is picked like on the server: at random
# among the suggestions without a word from the settings blacklist.
#
# The messages form one conversation like an SMS chat with the server: every
# message typed is stored as incoming, the reply as outgoing, so the context
# mode sees the history and excludes replies already sent. The conversation
# is kept in users/test-pipeline.json and deleted on start and exit; type
# "new" to start a new conversation.
# Type "exit" or press Ctrl+C to quit.
#
# Usage (from the Server directory):
#   python3 tools/test-pipeline.py
#   SERVER_DEBUG=1 python3 tools/test-pipeline.py   (also prints raw model output)
# ---------------------------------------------------------------------------
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
MATCHING_MODULE = os.path.join(HERE, "..", "backend", "matching.js")
RESPONSE_MODULE = os.path.join(HERE, "..", "backend", "gateway-message-response.js")
BLACKLIST_MODULE = os.path.join(HERE, "..", "backend", "blacklist.js")
STORAGE_MODULE = os.path.join(HERE, "..", "backend", "users-storage.js")
SENDER = "test-pipeline"
CONVERSATION_FILE = os.path.join(HERE, "..", "users", SENDER + ".json")

# Node bridge: load the real pipeline, then answer one line of stdin per request.
BRIDGE = r"""
const { initMatching, getMessageSuggestions } = require(process.argv[1]);
const { pickSuggestion } = require(process.argv[2]);
const { isBlacklisted } = require(process.argv[3]);
const { addMessage } = require(process.argv[4]);
const sender = process.argv[5];
const readline = require("readline");
const now = () => Math.floor(Date.now() / 1000).toString();
(async () => {
  await initMatching();
  process.stdout.write("__READY__\n");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    try {
      addMessage(sender, { text: line, timestamp: now(), type: "incoming" });
      const s = await getMessageSuggestions(line, sender);
      const options = s.map((o, i) => ({
        text: o[`message-content-${i + 1}`],
        timestamp: o[`timestamp-${i + 1}`],
        id: o[`message-id-${i + 1}`],
        score: o[`score-${i + 1}`],
        blocked: isBlacklisted(o[`message-content-${i + 1}`]),
      }));
      const reply = pickSuggestion(s);
      if (reply) {
        addMessage(sender, { text: reply.text, timestamp: now(), type: "outgoing" });
      }
      process.stdout.write(
        "__RESULT__" + JSON.stringify({ options, picked: reply && reply.option }) + "\n",
      );
    } catch (e) {
      process.stdout.write("__ERROR__" + (e && e.message ? e.message : e) + "\n");
    }
  });
})().catch((e) => {
  process.stdout.write("__FATAL__" + (e && e.message ? e.message : e) + "\n");
});
"""


def reset_conversation():
    if os.path.exists(CONVERSATION_FILE):
        os.remove(CONVERSATION_FILE)


def main():
    print("Loading matching pipeline (this can take a moment on first run)...")
    reset_conversation()

    proc = subprocess.Popen(
        ["node", "-e", BRIDGE, MATCHING_MODULE, RESPONSE_MODULE, BLACKLIST_MODULE,
         STORAGE_MODULE, SENDER],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=sys.stderr,
        text=True,
        # Node speaks UTF-8; without this Windows would use its ANSI code page.
        encoding="utf-8",
        bufsize=1,
    )

    # Wait until the bridge signals it is ready, echoing the loading logs.
    for line in proc.stdout:
        line = line.rstrip("\n")
        if line == "__READY__":
            sys.stdout.write("\n")  # finish the progress line
            sys.stdout.flush()
            break
        if line.startswith("__PROGRESS__"):
            # Overwrite the same line: "Embedding 32/5447 ..."
            sys.stdout.write("\rEmbedding " + line[len("__PROGRESS__"):] + " ...")
            sys.stdout.flush()
            continue
        if line.startswith("__FATAL__"):
            print("Failed to start pipeline:", line[len("__FATAL__"):])
            return 1
        if line:
            print(line)

    print("\nReady. Type a message and press Enter to test the pipeline.")
    print('Type "new" to start a new conversation, "exit" or Ctrl+C to quit.\n')

    try:
        while True:
            try:
                text = input("message> ").strip()
            except EOFError:
                break
            if not text:
                continue
            if text in ("exit", "quit"):
                break
            if text == "new":
                reset_conversation()
                print("New conversation.\n")
                continue

            started = time.time()
            proc.stdin.write(text + "\n")
            proc.stdin.flush()

            # Read lines until a protocol marker arrives (other lines are logs).
            result = None
            error = None
            for line in proc.stdout:
                line = line.rstrip("\n")
                if line.startswith("__RESULT__"):
                    result = json.loads(line[len("__RESULT__"):])
                    break
                if line.startswith("__ERROR__"):
                    error = line[len("__ERROR__"):]
                    break
                if line.startswith("__FATAL__"):
                    error = line[len("__FATAL__"):]
                    break
                if line:
                    print(line)

            elapsed = time.time() - started
            if error is not None:
                print(f"\nError: {error}\n")
                continue

            print(f"\nSuggestions ({elapsed:.1f}s, > = sent, score = cosine similarity):")
            for n, option in enumerate(result["options"], 1):
                mark = ">" if n == result["picked"] else " "
                blocked = "  (blacklisted)" if option["blocked"] else ""
                print(f"{mark} {n}. [{option['score']:.3f}] {option['text']}  "
                      f"[id={option['id']}, ts={option['timestamp']}]{blocked}")
            if result["picked"] is None:
                print("  All suggestions blacklisted, no reply.")
            print("")
    except KeyboardInterrupt:
        pass
    finally:
        print("\nBye.")
        proc.terminate()
        proc.wait()
        reset_conversation()

    return 0


if __name__ == "__main__":
    sys.exit(main())
