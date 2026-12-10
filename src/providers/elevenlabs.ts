import type { TTSRequest } from '../types.ts'

const API_URL      = 'https://api.elevenlabs.io/v1/text-to-speech'
const DEFAULT_VOICE = 'OzX4XHV73gGzB4RJbZkR'   // Partner Voice — profi hlas (ElevenLabs)
const DEFAULT_MODEL = 'eleven_multilingual_v2'

export async function callElevenLabs(req: TTSRequest, apiKey: string): Promise<ArrayBuffer> {
  const voiceId = req.voice ?? DEFAULT_VOICE
  const url     = `${API_URL}/${voiceId}`

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'xi-api-key':   apiKey,
      'Content-Type': 'application/json',
      'Accept':       'audio/mpeg',
    },
    body: JSON.stringify({
      text:       req.text,
      model_id:   req.model ?? DEFAULT_MODEL,
      // nižší stabilita + styl = živější, vřelejší projev
      voice_settings: { stability: 0.38, similarity_boost: 0.8, style: 0.35, use_speaker_boost: true },
    }),
  })

  if (!res.ok) {
    const err = await res.text()
    throw new Error(`ElevenLabs error ${res.status}: ${err}`)
  }

  return res.arrayBuffer()
}
