type Ink = { id: string; ink: string; title: string }

/** Draws an original screen print from its catalog entry. @example <Artwork {...item} /> */
export function Artwork({ id, ink, title }: Ink) {
  const stripes = Array.from({ length: 7 }, (_, i) => i)
  const paper = '#f8eed8'
  const navy = '#182d35'
  const pattern = () => {
    switch (id) {
      case 'orbit':
        return (
          <>
            <circle cx="160" cy="145" r="127" fill={ink} />
            <path d="M37 275a123 123 0 0 1 246 0v55H37z" fill={navy} />
            {stripes.map((i) => (
              <path
                key={i}
                d={`M${37 + i * 18} 330v-55a${123 - i * 18} ${123 - i * 18} 0 0 1 ${246 - i * 36} 0v55`}
                fill="none"
                stroke={paper}
                strokeWidth="6"
              />
            ))}
          </>
        )
      case 'current':
      case 'tide':
        return (
          <>
            <rect width="320" height="360" fill={ink} />
            <circle cx={id === 'tide' ? 80 : 230} cy="91" r="51" fill={id === 'tide' ? '#ffbf35' : paper} />
            {Array.from({ length: 12 }, (_, i) => (
              <path
                key={i}
                d={`M-12 ${130 + i * 19}q43 -46 86 0t86 0t86 0t86 0`}
                stroke={i < 6 ? paper : navy}
                strokeWidth="9"
                fill="none"
                transform={id === 'tide' ? 'rotate(-15 150 240)' : undefined}
              />
            ))}
          </>
        )
      case 'sprout':
      case 'grove':
        return (
          <>
            <rect width="320" height="360" fill={id === 'sprout' ? paper : ink} />
            <circle cx="160" cy="78" r="46" fill="#ef9224" />
            {Array.from({ length: 4 }, (_, i) => (
              <g
                transform={`translate(160 ${48 + i * 67})`}
                key={i}
                fill={id === 'sprout' ? (i % 2 === 0 ? navy : ink) : paper}
              >
                <path d="M-5 86 Q-6 0 -122 0 Q-122 86 -5 86Z" />
                <path d="M5 86 Q6 0 122 0 Q122 86 5 86Z" />
              </g>
            ))}
          </>
        )
      case 'pulse':
      case 'field':
        return (
          <g>
            <rect width="320" height="360" fill={ink} />
            {stripes.map((i) => (
              <g key={i} transform={`translate(${i * 40 + 22} 0)`}>
                <rect
                  y={45 + 45 * Math.cos(i * 1.1)}
                  width="30"
                  height={230 + 30 * Math.sin(i)}
                  rx="15"
                  fill={id === 'pulse' ? '#8f213a' : navy}
                />
                <rect y={85 + 39 * Math.cos(i * 1.1)} width="30" height="86" rx="15" fill={paper} />
              </g>
            ))}
          </g>
        )
      case 'arc':
      case 'portal':
        return (
          <>
            <rect width="320" height="360" fill={id === 'portal' ? navy : paper} />
            {stripes.map((i) => (
              <path
                key={i}
                d={`M${18 + 20 * i} 340V162a${142 - 20 * i} ${142 - 20 * i} 0 0 1 ${284 - 40 * i} 0v178`}
                fill={i % 2 === 0 ? ink : paper}
              />
            ))}
          </>
        )
      case 'dusk':
        return (
          <>
            <rect width="320" height="360" fill={ink} />
            {stripes.map((i) => (
              <circle key={i} cx={110 + i * 16} cy={130 + i * 16} r="96" fill={i % 2 === 0 ? '#f4a8ba' : navy} />
            ))}
          </>
        )
      default:
        return (
          <>
            <rect width="320" height="360" fill={id === 'rise' ? ink : paper} />
            {Array.from({ length: 24 }, (_, i) => (
              <path
                key={i}
                d="M156 132L149 24H171L164 132Z"
                transform={`rotate(${i * 15} 160 180)`}
                fill={id === 'rise' ? paper : ink}
              />
            ))}
            <circle cx="160" cy="180" r="51" fill={id === 'rise' ? navy : '#eb5133'} />
          </>
        )
    }
  }
  return (
    <svg role="img" aria-label={title} viewBox="0 0 320 360" xmlns="http://www.w3.org/2000/svg">
      <rect width="320" height="360" fill={paper} />
      {pattern()}
    </svg>
  )
}
