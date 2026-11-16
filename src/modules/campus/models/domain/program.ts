export interface AcademicProgramProps {
  id?: string;
  name: string;
  code: string;
  degreeLevel: 'PREGRADO' | 'POSGRADO';
  facultyId: string;
  isActive: boolean;
}

export class AcademicProgram {
  readonly id?: string;
  readonly name: string;
  readonly code: string;
  readonly degreeLevel: 'PREGRADO' | 'POSGRADO';
  readonly facultyId: string;
  readonly isActive: boolean;

  constructor(props: AcademicProgramProps) {
    this.id = props.id;
    this.name = props.name;
    this.code = props.code;
    this.degreeLevel = props.degreeLevel;
    this.facultyId = props.facultyId;
    this.isActive = props.isActive;
  }
}
