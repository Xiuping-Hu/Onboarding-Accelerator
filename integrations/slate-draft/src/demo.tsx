'use client';

import { useState } from 'react';
import { DraftEditor } from './index.js';

export function DraftDemo() {
  const [message, setMessage] = useState('');
  return (
    <div className="oa-draft-demo">
      <DraftEditor onConfirm={setMessage} />
      <label>
        Composer
        <textarea readOnly rows={4} value={message} />
      </label>
    </div>
  );
}
