import React from 'react';
import { Link } from 'react-router-dom';
import ImmunizationTrackerPanel from '../../components/vaccinations/ImmunizationTrackerPanel';
import './DoctorAssistantDashboard.css';
import { FiShield, FiArrowLeft, FiUsers } from 'react-icons/fi';

const DoctorAssistantImmunization = () => {
    return (
        <div className="da-container">
            <div className="da-header">
                <div className="da-title-wrap">
                    <h1 className="da-title">
                        <FiShield style={{ color: '#0ea5e9' }} />
                        Immunization & Vaccination Tracker
                    </h1>
                    <p className="da-subtitle">
                        Doctor-prescribed OPD vaccines, administration tracking, next-dose scheduling & automated email reminders (7 days, 1 day, same day)
                    </p>
                </div>
                <div className="da-header-actions">
                    <Link to="/assistant/dashboard" className="da-btn da-btn-secondary">
                        <FiArrowLeft />
                        Clinical Preparation
                    </Link>
                    <Link to="/assistant/queue" className="da-btn da-btn-primary">
                        <FiUsers />
                        Patient Queue
                    </Link>
                </div>
            </div>

            <ImmunizationTrackerPanel />
        </div>
    );
};

export default DoctorAssistantImmunization;
