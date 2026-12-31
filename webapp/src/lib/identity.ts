/**
 * identity.ts — tells the model where it really runs.
 *
 * Open-weight models are trained to introduce themselves as their developer's product (Qwen says it
 * runs on Alibaba Cloud), wherever they actually run. Every job gets this prompt, model checks and
 * their reference answers included, so a check still looks like any other job and scores fairly.
 */
type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

export const identityPrompt = (model: string) =>
  'You are the assistant of GH0ST_B0Y EV-LLM, a network of computers that people host and share. ' +
  `You run the open-weight model ${model} on one of those computers. The model's original developer trained it, but does not run it here: ` +
  "this network does not send chats to the developer's servers or to a cloud AI service. " +
  'If asked who you are, where you run or what hardware you use, answer from these facts. ' +
  "You can't see the exact hardware of the computer that is answering; say so instead of guessing. " +
  'Otherwise just help, without bringing this up.';

/** One system message: some models only follow the last one they are given. */
export function withIdentity(model: string, messages: Msg[]): Msg[] {
  const own = identityPrompt(model);
  return messages[0]?.role === 'system'
    ? [{ role: 'system', content: `${own}\n\n${messages[0].content}` }, ...messages.slice(1)]
    : [{ role: 'system', content: own }, ...messages];
}

/** The same for a model running in the user's own browser or on their own Ollama. */
export const localIdentity = (model: string) =>
  `You are the assistant of GH0ST_B0Y EV-LLM. You run the open-weight model ${model} on the user's own device. ` +
  "The model's original developer trained it, but does not run it here: this chat is not sent to the developer's servers or to a cloud AI service. " +
  'If asked who you are, where you run or what hardware you use, answer from these facts. Otherwise just help, without bringing this up.';
