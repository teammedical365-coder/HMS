import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import AbdmHiuDashboard from '../../components/abdm/m3/AbdmHiuDashboard';
import { isPlatformAdminForAbha, getCurrentAuthUser } from '../../utils/abdmAccess';

const AbdmHiuPage = () => {
    const [searchParams] = useSearchParams();
    const currentUser = getCurrentAuthUser({ context: 'staff' }) || {};
    const isPlatformAdmin = isPlatformAdminForAbha(currentUser);
    const [hospitalIdInput, setHospitalIdInput] = useState(searchParams.get('hospitalId') || '');

    return (
        <div style={{ padding: '20px', maxWidth: '1320px', margin: '0 auto', display: 'grid', gap: '16px' }}>
            {isPlatformAdmin && (
                <div
                    style={{
                        background: '#ffffff',
                        border: '1px solid #e2e8f0',
                        borderRadius: '12px',
                        padding: '12px 16px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '12px',
                        flexWrap: 'wrap',
                    }}
                >
                    <label htmlFor="m3-platform-hospital-id" style={{ fontSize: '0.82rem', fontWeight: 600, color: '#334155' }}>
                        Target Facility Hospital ID (Platform Admin Scope):
                    </label>
                    <input
                        id="m3-platform-hospital-id"
                        type="text"
                        value={hospitalIdInput}
                        onChange={(e) => setHospitalIdInput(e.target.value.trim())}
                        placeholder="Enter 24-char hospitalId..."
                        style={{
                            padding: '6px 10px',
                            border: '1px solid #cbd5e1',
                            borderRadius: '8px',
                            fontSize: '0.84rem',
                            minWidth: '240px',
                        }}
                    />
                </div>
            )}
            <AbdmHiuDashboard hospitalIdOverride={isPlatformAdmin ? hospitalIdInput : ''} />
        </div>
    );
};

export default AbdmHiuPage;
