import React, { useState } from 'react';
import { FiShield, FiSend, FiActivity } from 'react-icons/fi';
import HipConsentArtefactsPanel from './HipConsentArtefactsPanel';
import HipDataTransferPanel from './HipDataTransferPanel';
import './AbdmHip.css';

const AbdmHipDashboard = ({
    mode = 'hospital',
    title,
    initialTab = 'consents',
    className = '',
}) => {
    const [activeTab, setActiveTab] = useState(
        initialTab === 'transfers' ? 'transfers' : 'consents'
    );

    const heading = title || (mode === 'clinic'
        ? 'Clinic ABDM M2 HIP — Consents & Encrypted Transfers'
        : 'Hospital ABDM M2 HIP — Consents & Encrypted Transfers');

    return (
        <div className={`abdm-hip-card abdm-hip-stack ${className}`}>
            <div className="abdm-hip-header">
                <div className="abdm-hip-title-group">
                    <h3 className="abdm-hip-title">
                        <FiActivity size={16} />
                        {heading}
                    </h3>
                    <p className="abdm-hip-subtitle">
                        Monitor HIE-CM v3 consent artefacts granted by patients and encrypted Curve25519 FHIR R4 data transfers delivered within the 20-minute SLA.
                    </p>
                </div>
            </div>

            <div className="abdm-hip-tabs" role="tablist" aria-label="ABDM HIP Monitoring Tabs">
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'consents'}
                    className={`abdm-hip-tab ${activeTab === 'consents' ? 'abdm-hip-tab--active' : ''}`}
                    onClick={() => setActiveTab('consents')}
                >
                    <FiShield size={14} />
                    Consent Artefacts
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'transfers'}
                    className={`abdm-hip-tab ${activeTab === 'transfers' ? 'abdm-hip-tab--active' : ''}`}
                    onClick={() => setActiveTab('transfers')}
                >
                    <FiSend size={14} />
                    Health Information Transfers
                </button>
            </div>

            {activeTab === 'consents' ? (
                <HipConsentArtefactsPanel />
            ) : (
                <HipDataTransferPanel />
            )}
        </div>
    );
};

export default AbdmHipDashboard;
